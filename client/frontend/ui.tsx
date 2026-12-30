import {
  Button,
  Card,
  Badge,
  Alert,
  Dialog,
  Portal,
  Input,
  Textarea,
  Progress,
  Switch,
  Group,
  createSystem,
  defaultConfig,
  defineConfig,
  ChakraProvider,
} from "@chakra-ui/react";
import { CacheProvider } from "@emotion/react";
import createCache from "@emotion/cache";
import { X, RefreshCw } from "lucide-react";
import {
  createContext,
  useContext,
  useState,
  type ReactNode,
  type ComponentProps,
} from "react";
import { explain } from "./api";
type Tone = "neutral" | "primary" | "success" | "warning" | "danger" | "info";
const token = (name: string) => ({ value: `var(--theme-${name})` });
function palette(role: Tone) {
  const solid = `var(--theme-${role}-solid)`;
  const subtle = `var(--theme-${role}-subtle)`;
  return {
    fg: token(`${role}-fg`),
    contrast: token("on-solid"),
    solid: token(`${role}-solid`),
    subtle: token(`${role}-subtle`),
    muted: role === "primary"
      ? token("primary-muted")
      : { value: `color-mix(in srgb, ${subtle} 86%, ${solid})` },
    emphasized: { value: `color-mix(in srgb, ${subtle} 66%, ${solid})` },
    border: token(`${role}-border`),
    focusRing: token(`${role}-border`),
  };
}
export const system = createSystem(
  defaultConfig,
  defineConfig({
    globalCss: { html: { colorPalette: "primary" } },
    theme: {
      tokens: {
        fonts: {
          body: { value: 'system-ui, -apple-system, "Segoe UI", sans-serif' },
          heading: { value: "system-ui, sans-serif" },
        },
      },
      semanticTokens: {
        colors: {
          primary: palette("primary"),
          neutral: palette("neutral"),
          success: palette("success"),
          warning: palette("warning"),
          danger: palette("danger"),
          info: palette("info"),
          bg: {
            DEFAULT: token("canvas"),
            panel: token("surface"),
            subtle: token("subtle"),
            muted: token("hover"),
            emphasized: token("line"),
            inverted: token("neutral-solid"),
            error: token("danger-subtle"),
            warning: token("warning-subtle"),
            success: token("success-subtle"),
            info: token("info-subtle"),
          },
          fg: {
            DEFAULT: token("ink"),
            subtle: token("muted"),
            muted: token("muted"),
            inverted: token("on-solid"),
            error: token("danger-fg"),
            warning: token("warning-fg"),
            success: token("success-fg"),
            info: token("info-fg"),
          },
          border: {
            DEFAULT: token("line"),
            subtle: token("line"),
            muted: token("line"),
            emphasized: token("line-strong"),
            inverted: token("muted"),
            error: token("danger-border"),
            warning: token("warning-border"),
            success: token("success-border"),
            info: token("info-border"),
          },
        },
      },
    },
  }),
);
const nonce = document.querySelector<HTMLMetaElement>(
  'meta[name="csp-nonce"]',
)?.content;
const cache = createCache({ key: "cur", nonce });
export function UIProvider({ children }: { children: ReactNode }) {
  return (
    <CacheProvider value={cache}>
      <ChakraProvider value={system}>{children}</ChakraProvider>
    </CacheProvider>
  );
}
type AppActions = {
  notify: (text: string, error?: boolean) => void;
  preview: (path: string) => void;
  proposal: (id: string) => void;
  refreshWorkspaceListing: () => void;
  sudo: boolean;
  elevate: () => Promise<void>;
};
export const UIContext = createContext<AppActions>({
  notify: () => {},
  preview: () => {},
  proposal: () => {},
  refreshWorkspaceListing: () => {},
  sudo: false,
  elevate: async () => {},
});
export const useUI = () => useContext(UIContext);
export { Group };
export function Action({
  run,
  children,
  tone,
  ...props
}: Omit<ComponentProps<typeof Button>, "onClick" | "colorPalette"> & {
  tone?: Tone;
  run?: () => unknown | Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const { notify } = useUI();
  return (
    <Button
      size="sm"
      variant="outline"
      colorPalette={tone ?? (props.variant === "solid" ? "primary" : "neutral")}
      {...props}
      loading={busy}
      onClick={
        run
          ? async () => {
              setBusy(true);
              try {
                await run();
              } catch (e) {
                notify(explain(e), true);
              } finally {
                setBusy(false);
              }
            }
          : undefined
      }
    >
      {children}
    </Button>
  );
}
export function IconAction({
  label,
  run,
  children,
  disabled,
  id,
}: {
  label: string;
  run: () => unknown | Promise<unknown>;
  children: ReactNode;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <Action
      id={id}
      aria-label={label}
      title={label}
      run={run}
      variant="ghost"
      disabled={disabled}
      className="icon-action"
    >
      {children}
    </Action>
  );
}
export function Refresh({ run }: { run: () => unknown | Promise<unknown> }) {
  return (
    <IconAction label="更新" run={run}>
      <RefreshCw size={16} />
    </IconAction>
  );
}
export function Panel({
  title,
  actions,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card.Root variant="outline" className="panel">
      {(title || actions) && (
        <Card.Header className="panel-header">
          <div className="spread">
            <h2>{title}</h2>
            <div className="actions">{actions}</div>
          </div>
        </Card.Header>
      )}
      <Card.Body className="panel-body">{children}</Card.Body>
    </Card.Root>
  );
}
export function Status({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: Tone;
}) {
  return (
    <Badge colorPalette={tone} variant="subtle" size="sm">
      {children}
    </Badge>
  );
}
export function Notice({
  children,
  error = false,
}: {
  children: ReactNode;
  error?: boolean;
}) {
  return (
    <Alert.Root
      status={error ? "error" : "info"}
      colorPalette={error ? "danger" : "info"}
      className="notice"
    >
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description>{children}</Alert.Description>
      </Alert.Content>
    </Alert.Root>
  );
}
export function Busy({ label = "取得中" }: { label?: string }) {
  return (
    <div role="status" className="busy">
      <Progress.Root value={null} size="xs">
        <Progress.Track>
          <Progress.Range />
        </Progress.Track>
      </Progress.Root>
      <small>{label}</small>
    </div>
  );
}
export function Modal({
  title,
  children,
  close,
  wide = false,
}: {
  title: ReactNode;
  children: ReactNode;
  close: () => void;
  wide?: boolean;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(e) => {
        if (!e.open) close();
      }}
      size={wide ? "xl" : "md"}
      placement="center"
      scrollBehavior="inside"
    >
      <Portal>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content className="modal">
            <Dialog.Header>
              <Dialog.Title>{title}</Dialog.Title>
              <Dialog.CloseTrigger asChild>
                <Button
                  size="xs"
                  variant="ghost"
                  colorPalette="neutral"
                  aria-label="閉じる"
                >
                  <X size={18} />
                </Button>
              </Dialog.CloseTrigger>
            </Dialog.Header>
            <Dialog.Body className="form">{children}</Dialog.Body>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
export function Field({
  label,
  children,
}: {
  label: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
export function TextInput(props: ComponentProps<typeof Input>) {
  return <Input size="sm" {...props} />;
}
export function Area(props: ComponentProps<typeof Textarea>) {
  return <Textarea size="sm" {...props} />;
}
export function Select({
  value,
  onChange,
  options,
  id,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  options: (string | { value: string; label: string })[];
  id?: string;
  disabled?: boolean;
}) {
  return (
    <select
      id={id}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      {options.map((o) =>
        typeof o === "string" ? (
          <option key={o}>{o}</option>
        ) : (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ),
      )}
    </select>
  );
}
export function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="check">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      {children}
    </label>
  );
}
export function Toggle({ checked, onChange, children }: {
  checked: boolean;
  onChange: (value: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Switch.Root checked={checked} onCheckedChange={(e) => onChange(e.checked)}>
      <Switch.HiddenInput />
      <Switch.Control><Switch.Thumb /></Switch.Control>
      <Switch.Label>{children}</Switch.Label>
    </Switch.Root>
  );
}
export function Tabs({
  items,
  active,
  select,
}: {
  items: readonly [string, string][];
  active: string;
  select: (s: string) => void;
}) {
  return (
    <nav className="tabs" aria-label="項目">
      {items.map(([key, label]) => (
        <button
          key={key}
          type="button"
          className={active === key ? "active" : ""}
          aria-current={active === key ? "page" : undefined}
          onClick={() => select(key)}
        >
          {label}
        </button>
      ))}
    </nav>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}
export function Raw({ value }: { value: unknown }) {
  return (
    <details>
      <summary>JSONを確認</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}
export function useAsync<T>(loader: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const reload = async () => {
    try {
      setError("");
      const r = await loader();
      setData(r);
      return r;
    } catch (e) {
      setError(explain(e));
      throw e;
    }
  };
  return { data, error, reload, setData };
}
