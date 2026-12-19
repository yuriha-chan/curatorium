/* Container-local TCP -> authenticated Curatorium stream bridge.
 * No external socket is opened here. The http service owns proxy parsing and egress.
 * Built statically for the host architecture, so container images need no SDK or shell.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int send_all(int fd, const void *bytes, size_t size) {
    const char *p = bytes;
    while (size) {
        ssize_t n = send(fd, p, size, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += n;
        size -= (size_t)n;
    }
    return 0;
}

/* Handshakes contain only the broker/service status. Never read into the raw stream. */
static int read_status(int fd, char *line, size_t capacity) {
    for (size_t i = 0; i + 1 < capacity; i++) {
        ssize_t n;
        do { n = recv(fd, line + i, 1, 0); } while (n < 0 && errno == EINTR);
        if (n != 1) return -1;
        if (line[i] == '\n') {
            line[i + 1] = 0;
            return 0;
        }
    }
    return -1;
}

static int service_stream(const char *path, int *denied) {
    const char connect_request[] = "{\"op\":\"connect\",\"to\":\"http\"}\n";
    const char proxy_request[] = "{\"op\":\"proxy\"}\n";
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    if (strlen(path) >= sizeof(addr.sun_path)) return -1;
    strcpy(addr.sun_path, path);
    /* Same transient-offer retry as the initial Python SDK. */
    for (int attempt = 0; attempt < 5; attempt++) {
        char status[256];
        int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (fd < 0) return -1;
        if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0 &&
            send_all(fd, connect_request, sizeof(connect_request) - 1) == 0 &&
            read_status(fd, status, sizeof(status)) == 0) {
            if (!strcmp(status, "{\"ok\":true}\n")) {
                if (send_all(fd, proxy_request, sizeof(proxy_request) - 1) == 0 &&
                    read_status(fd, status, sizeof(status)) == 0 &&
                    !strcmp(status, "{\"ok\":true}\n")) return fd;
                close(fd);
                return -1;
            }
            if (!strcmp(status, "{\"error\":\"service_denied\"}\n") ||
                !strcmp(status, "{\"error\":\"inactive_identity\"}\n")) {
                *denied = 1;
                close(fd);
                return -1;
            }
            if (strcmp(status, "{\"error\":\"service_unavailable\"}\n")) {
                close(fd);
                return -1;
            }
        } else {
            close(fd);
            return -1;
        }
        close(fd);
        usleep(500000);
    }
    return -1;
}

struct pair { int src, dst; };

static void *transfer(void *data) {
    struct pair *p = data;
    char buffer[32768];
    for (;;) {
        ssize_t n = recv(p->src, buffer, sizeof(buffer), 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0 || send_all(p->dst, buffer, (size_t)n) < 0) break;
    }
    /* The broker closes both sides when either peer closes. */
    shutdown(p->src, SHUT_RDWR);
    shutdown(p->dst, SHUT_RDWR);
    return NULL;
}

static void bridge(int client, const char *path) {
    int denied = 0;
    int peer = service_stream(path, &denied);
    if (peer < 0) {
        const char *reply = denied ?
            "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n" :
            "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        send_all(client, reply, strlen(reply));
        return;
    }
    struct pair request = {client, peer}, response = {peer, client};
    pthread_t worker;
    if (pthread_create(&worker, NULL, transfer, &request) == 0) {
        transfer(&response);
        pthread_join(worker, NULL);
    }
    close(peer);
}

static void die_with_parent(pid_t parent) {
    if (prctl(PR_SET_PDEATHSIG, SIGTERM) < 0 || getppid() != parent) _exit(1);
}

static void listen_loop(int listener, const char *path, pid_t parent) {
    die_with_parent(parent);
    signal(SIGCHLD, SIG_IGN);
    for (;;) {
        int fd = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
        if (fd < 0) {
            if (errno == EINTR) continue;
            _exit(1);
        }
        pid_t owner = getpid();
        pid_t worker = fork();
        if (worker == 0) {
            die_with_parent(owner);
            close(listener);
            bridge(fd, path);
            close(fd);
            _exit(0);
        }
        close(fd);
    }
}

int main(int argc, char **argv) {
    if (argc < 2) return 1;
    const char *path = getenv("CURATORIUM_SOCKET");
    if (!path || !*path) return 1;
    int listener = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    struct sockaddr_in address = {
        .sin_family = AF_INET,
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
        .sin_port = htons(3128)
    };
    if (listener < 0 || bind(listener, (struct sockaddr *)&address, sizeof(address)) < 0 ||
        listen(listener, SOMAXCONN) < 0) {
        perror("curatorium proxy listen");
        return 1;
    }
    pid_t parent = getpid();
    pid_t child = fork();
    if (child < 0) { perror("curatorium proxy fork"); return 1; }
    if (child == 0) listen_loop(listener, path, parent);
    close(listener);
    execvp(argv[1], argv + 1);
    perror("curatorium proxy command");
    kill(child, SIGTERM);
    return 1;
}
