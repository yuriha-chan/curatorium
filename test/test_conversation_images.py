import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import conversation
import dialogue
import dialogue_tools
import workspace


PNG = b"\x89PNG\r\n\x1a\nfixture"
ROUTE = {"provider": "chatgpt", "model": "test", "context": "session"}


class ConversationImageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.enterContext(patch.object(workspace, "ROOT", temp.name))
        self.enterContext(patch.object(conversation, "DATABASE", self.root / "history.sqlite3"))
        workspace.write_file("attachment/good.png", PNG)

    def test_only_markdown_embeddings_are_read(self):
        examples = (
            "`![description](/shared/path/to/image.png)`\n\n"
            "```markdown\n![code](/shared/code.png)\n```\n\n"
            "    ![indented](/shared/indented.png)\n\n"
            r"\![literal](/shared/escaped.png)" "\n\n"
            "[normal link](/shared/link.png)\n\n"
            "![external](https://example.com/image.png)\n\n"
            "<img src='/shared/html.png'>\n"
        )
        with patch.object(workspace, "read_file", wraps=workspace.read_file) as read:
            self.assertEqual(conversation.content(examples), examples)
            read.assert_not_called()
            output = conversation.content(examples + "\n![real](/shared/attachment/good.png)")
            read.assert_called_once_with("attachment/good.png")
        self.assertEqual(output[1]["type"], "input_image")
        self.assertNotIn("Image read failed", output[0]["text"])

        # An indented code block at the start of a history message should not
        # turn into inline Markdown because of the synthetic message ID prefix.
        source = "    ![example](/shared/absent.png)"
        self.assertEqual(conversation.message_items({"id": 1, "role": "user", "content": source}, ROUTE),
                         [{"role": "user", "content": "[message 1]\n" + source}])
        with patch.object(conversation.MARKDOWN, "parse") as parse:
            self.assertEqual(conversation.content("No image syntax"), "No image syntax")
            parse.assert_not_called()

    def test_agent_messages_do_not_read_recipient_images(self):
        event = {"id": 1, "role": "user", "content": "![image](/shared/attachment/good.png)"}
        with patch.object(workspace, "read_file", wraps=workspace.read_file) as read:
            for metadata in ({"delivery_id": 1, "sender": 2}, {"delivery_id": 2}):
                self.assertEqual(conversation.message_items({**event, **metadata}, ROUTE),
                                 [{"role": "user", "content": "[message 1]\n" + event["content"]}])
            read.assert_not_called()
            for metadata in ({}, {"delivery_id": 3, "sender": None}):
                parts = conversation.message_items({**event, **metadata}, ROUTE)[0]["content"]
                self.assertEqual(parts[1]["type"], "input_image")

    def test_reference_links_and_literal_shared_paths(self):
        paths = ["attachment/(plot).png", "attachment/添付.png",
                 "attachment/a%20b.png", "attachment/a b.png"]
        for path in paths:
            workspace.write_file(path, PNG)
        source = (
            '![plot](/shared/attachment/(plot).png "Title")\n'
            '![ref][picture]\n'
            '![encoded](/shared/attachment/a%20b.png)\n'
            '![spaces](</shared/attachment/a b.png>)\n\n'
            '[picture]: /shared/attachment/添付.png\n'
        )
        self.assertEqual(list(conversation.image_references(source)), ["/shared/" + path for path in paths])
        output = conversation.content(source)
        self.assertEqual(output[0]["text"], source)
        self.assertEqual([part["type"] for part in output[1:]], ["input_image"] * len(paths))

    def test_missing_and_unreadable_images_are_nonfatal(self):
        workspace.write_file("attachment/text.png", b"not an image")
        (self.root / "attachment" / "link.png").symlink_to("good.png")
        cases = (
            ("missing.png", "file not found"),
            ("attachment/text.png", "unsupported image format"),
            ("attachment/link.png", "cannot read file"),
            ("../outside.png", "invalid image path or file"),
        )
        for path, reason in cases:
            with self.subTest(path=path):
                source = f"![image](/shared/{path})"
                note = f'[Image read failed: "/shared/{path}" ({reason})]'
                self.assertEqual(conversation.content(source), source + "\n" + note)
                mixed = conversation.content(source + "\n![real](/shared/attachment/good.png)")
                self.assertIn(note, mixed[0]["text"])
                self.assertEqual(mixed[1]["type"], "input_image")

        cid = conversation.create(initial="!messages[1-]\n!contextUsage\n")
        workspace.write_file(conversation.context_path(cid), b"@/shared/absent.md")
        with self.assertRaises(FileNotFoundError):
            conversation.context_request(cid, ROUTE, "prompt", {})

    def test_tool_result_decoded_before_parsing(self):
        result = {"ok": {"output": [
            "```markdown\n![example](/shared/path/to/image.png)\n```\n\n"
            "![image](/shared/attachment/good.png)\n"
            "![missing](/shared/missing.png)"
        ]}}
        payload = dialogue_tools.tool_result_text(result)
        event = {"id": 2, "call": {"id": "call_2", "name": "shell", "arguments": {}},
                 "model": ROUTE, "result": payload}
        for fallback in (False, True):
            items = conversation.tool_items({**event, "fallback": fallback}, ROUTE)
            self.assertIn(payload, items[-2].get("output", items[-2].get("content", "")))
            parts = items[-1]["content"]
            self.assertIn("file not found", parts[0]["text"])
            self.assertIn("/shared/missing.png", parts[0]["text"])
            self.assertNotIn("/shared/path/to/image.png", parts[0]["text"])
            self.assertEqual(parts[1]["type"], "input_image")
            self.assertEqual(len(parts), 2)
        truncated = dialogue_tools.tool_result_text({"ok": result["ok"]["output"][0] + "x" * 16000})
        self.assertIn("Tool result truncated", truncated)
        self.assertEqual(list(conversation.tool_image_references(truncated)), [])

    def test_missing_image_in_history_and_tool_result_does_not_abort_chat(self):
        cid = conversation.create(initial="!messages[1-]\n!contextUsage\n")
        observed = []
        def infer(*args, **kwargs):
            observed.append(args[1]["input"])
            if len(observed) == 1:
                return {"ok": {"calls": [{"id": "call_1", "name": "shell", "arguments": {}}],
                               "history": [], "fallback": False}}
            return {"ok": {"calls": [], "text": "done"}}
        with patch.object(dialogue_tools, "rpc", return_value={"ok":1}), \
             patch.object(dialogue_tools, "service", side_effect=infer), \
             patch.object(dialogue_tools, "call_tool", return_value={"ok":"![missing](/shared/tool.png)"}):
            for text in ("![missing](/shared/old.png)","next"):
                conversation.append(cid,{"role":"user","content":text})
                answer = dialogue_tools.dialogue_turn(lambda:conversation.context_request(cid,ROUTE,"prompt",{}),ROUTE,{},None,str(cid),on_event=lambda event:conversation.append(cid,event),on_update=lambda mid,event:conversation.update_event(cid,mid,event))
                self.assertEqual(answer["ok"]["text"],"done")
        self.assertEqual(len(observed), 3)
        self.assertIn("file not found", json.dumps(observed[0]))
        self.assertIn("/shared/tool.png", json.dumps(observed[1]))
        self.assertIn("file not found", json.dumps(observed[2]))
        self.assertNotIn("context_or_file_failed", json.dumps(conversation.history(cid)))


if __name__ == "__main__":
    unittest.main()
