import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import secrets_service


class SecretServiceTest(unittest.TestCase):
    def test_value_and_subject_policy_live_in_service(self):
        root = {"type":"root","instance":"default","id":"root-generation","scope":["admin"]}
        worker = {"type":"worker","instance":"a","id":"worker-generation","scope":["basic"]}
        denied = {"type":"worker","instance":"b","id":"another-generation","scope":["basic"]}
        with tempfile.TemporaryDirectory() as temporary, patch.object(secrets_service,"DATABASE",str(Path(temporary)/"secrets.sqlite3")):
            handle = secrets_service.handle
            self.assertEqual(handle(denied,{"op":"set","name":"example","value":"value","consumers":[]}),{"error":"secret_denied"})
            self.assertEqual(handle({**root,"scope":["basic"]},{"op":"set","name":"example","value":"value","consumers":[]}),{"error":"secret_denied"})
            self.assertEqual(handle(root,{"op":"set","name":"example","value":"value","consumers":[{"type":"worker","instance":"a"}]}),{"ok":True})
            self.assertEqual(handle(root,{"op":"list"}),{"ok":[{"name":"example","consumers":[{"type":"worker","instance":"a"}]}]})
            self.assertEqual(handle(root,{"op":"get","name":"example"}),{"error":"secret_denied"})
            self.assertEqual(handle(worker,{"op":"get","name":"example"}),{"ok":"value"})
            self.assertEqual(handle(denied,{"op":"get","name":"example"}),{"error":"secret_denied"})
            self.assertEqual(handle(root,{"op":"consumers","name":"example","consumers":[{"type":"worker"}]}),{"ok":True})
            self.assertEqual(handle(denied,{"op":"get","name":"example"}),{"ok":"value"})
            self.assertEqual(handle(root,{"op":"delete","name":"example"}),{"ok":True})
            self.assertEqual(handle(worker,{"op":"get","name":"example"}),{"error":"secret_denied"})
