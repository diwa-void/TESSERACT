"""Unit tests for the pure parts of colab_server.py.

Runs without a GPU, torch, or a model:

    python -m unittest test_server_units -v
"""

import os
import threading
import unittest
from unittest import mock

# Must be set before importing the server: no model load, no cell startup.
os.environ["TESSERACT_SKIP_LOAD"] = "1"
os.environ["TESSERACT_FAKE_MODEL"] = "1"
os.environ.pop("TESSERACT_TOKEN", None)

import colab_server as srv  # noqa: E402


DDG_HTML = """
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">
      First <b>result</b>
    </a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Snippet one.</a>
  <h2 class="result__title">
    <a class="result__a" href="https://www.second.org/page">Second result</a>
  </h2>
  <a class="result__snippet">Snippet two.</a>
  <a class="result__a" href="/internal/relative">Relative should be dropped</a>
</div>
"""


class SearchParsingTests(unittest.TestCase):
    def test_parse_anchors_extracts_titles_urls_snippets(self):
        results = srv._parse_anchors(DDG_HTML, "result__a", 5)
        self.assertEqual(len(results), 2)
        self.assertEqual(results[0].title, "First result")
        self.assertEqual(results[0].url, "https://example.com/a?x=1")
        self.assertEqual(results[0].domain, "example.com")
        self.assertEqual(results[0].snippet, "Snippet one.")
        self.assertEqual(results[1].domain, "second.org")
        self.assertEqual(results[1].snippet, "Snippet two.")

    def test_parse_anchors_respects_limit(self):
        self.assertEqual(len(srv._parse_anchors(DDG_HTML, "result__a", 1)), 1)

    def test_parse_anchors_ignores_unknown_class(self):
        self.assertEqual(srv._parse_anchors(DDG_HTML, "result__missing", 5), [])

    def test_unwrap_ddg_link(self):
        self.assertEqual(
            srv._unwrap_ddg_link("https://duckduckgo.com/l/?uddg=https%3A%2F%2Fa.io%2Fb"),
            "https://a.io/b",
        )
        self.assertEqual(srv._unwrap_ddg_link("https://a.io/b"), "https://a.io/b")


class ShouldSearchTests(unittest.TestCase):
    def test_time_sensitive_question_searches(self):
        self.assertTrue(srv.should_search("What is the latest Python release?"))

    def test_plain_question_searches(self):
        self.assertTrue(srv.should_search("How do I make sourdough rise faster?"))

    def test_short_message_does_not_search(self):
        self.assertFalse(srv.should_search("hi"))
        self.assertFalse(srv.should_search("thanks!"))

    def test_code_does_not_search(self):
        self.assertFalse(srv.should_search("Why does this fail? ```python\nprint(1/0)\n```"))

    def test_greeting_does_not_search(self):
        self.assertFalse(srv.should_search("hello there, what is up?"))


class PromptTests(unittest.TestCase):
    def test_budget_keeps_newest_turns(self):
        msgs = [{"role": "user", "content": "x" * 4000},
                {"role": "assistant", "content": "y" * 4000},
                {"role": "user", "content": "final question"}]
        kept = srv.budget_messages(msgs, max_chars=4000)
        self.assertEqual(kept[-1]["content"], "final question")
        self.assertLess(len(kept), len(msgs))

    def test_budget_keeps_final_message_even_when_huge(self):
        kept = srv.budget_messages([{"role": "user", "content": "z" * 9000}], max_chars=1000)
        self.assertEqual(len(kept), 1)

    def test_long_message_is_truncated(self):
        cleaned = srv._clean_messages([srv.ChatMessage(role="user", content="a" * 9000)])
        self.assertEqual(len(cleaned[0]["content"]), srv.MAX_MESSAGE_CHARS)

    def test_image_lands_on_last_user_turn(self):
        payload = srv.build_chat_messages(
            [srv.ChatMessage(role="user", content="first"),
             srv.ChatMessage(role="assistant", content="answer"),
             srv.ChatMessage(role="user", content="and now?")],
            image=object(),
        )
        self.assertEqual(payload[0]["role"], "system")
        blocks = payload[-1]["content"]
        self.assertIsInstance(blocks, list)
        self.assertEqual(blocks[0]["type"], "image")
        self.assertEqual(blocks[1]["text"], "and now?")
        self.assertIsInstance(payload[1]["content"], str)

    def test_no_image_keeps_plain_strings(self):
        payload = srv.build_chat_messages([srv.ChatMessage(role="user", content="hi")], image=None)
        self.assertTrue(all(isinstance(m["content"], str) for m in payload))

    def test_empty_history_falls_back(self):
        payload = srv.build_chat_messages([], image=None)
        self.assertEqual(payload[-1]["content"], "Hello.")

    def test_plain_messages_collapses_image_blocks(self):
        payload = [{"role": "user", "content": [
            {"type": "image", "image": object()},
            {"type": "text", "text": "what is this"},
        ]}]
        self.assertEqual(srv.plain_messages(payload)[0]["content"], "what is this")

    def test_grounding_block_shape(self):
        source = srv.SearchResult(title="T", url="https://e.com", snippet="S", domain="e.com")
        grounded = srv.ground_with_sources("question", [source])
        self.assertIn("--- Web search results ---", grounded)
        self.assertIn("[1] T (e.com)", grounded)
        self.assertIn("--- end of results ---", grounded)


SOURCE = srv.SearchResult(title="T", url="https://e.com", snippet="S", domain="e.com")


def _collect(messages, **kwargs):
    """Run the streaming generator and capture the payload the model was given."""
    seen = {}

    def fake_reply(payload, image, max_new_tokens):
        seen["payload"] = payload
        yield "ok "

    request = srv.ChatRequest(
        messages=[srv.ChatMessage(**m) for m in messages],
        search=kwargs.pop("search", False),
    )
    with mock.patch.object(srv.ENGINE, "reply", fake_reply), \
         mock.patch.object(srv, "web_search", lambda q, limit=4: ("fake", [SOURCE])):
        events = list(srv._reply_stream(request))
    return events, seen.get("payload", [])


class StreamTests(unittest.TestCase):
    def test_grounding_lands_on_the_user_turn(self):
        events, payload = _collect(
            [{"role": "user", "content": "What is the latest Python release?"}], search=True
        )
        self.assertIn("--- Web search results ---", payload[-1]["content"])
        self.assertEqual(events[-1]["type"], "done")
        self.assertTrue(events[-1]["complete"])

    def test_grounding_never_rewrites_the_last_message_when_it_is_the_assistant(self):
        events, payload = _collect(
            [{"role": "user", "content": "What is the latest Python release?"},
             {"role": "assistant", "content": "I am not sure."}],
            search=True,
        )
        self.assertEqual(payload[-1]["role"], "assistant")
        self.assertEqual(payload[-1]["content"], "I am not sure.")
        self.assertIn("--- Web search results ---", payload[1]["content"])
        self.assertEqual(events[-1]["type"], "done")

    def test_empty_generation_is_an_error_not_a_finished_answer(self):
        with mock.patch.object(srv.ENGINE, "reply", lambda *a, **k: iter(())), \
             mock.patch.object(srv, "web_search", lambda q, limit=4: ("fake", [SOURCE])):
            events = list(srv._reply_stream(srv.ChatRequest(
                messages=[srv.ChatMessage(role="user", content="hello there")], search=False,
            )))
        self.assertEqual(events[-1]["type"], "error")
        self.assertNotIn("done", [e["type"] for e in events])

    def test_failed_generation_emits_an_error_event(self):
        def boom(payload, image, max_new_tokens):
            raise RuntimeError("generation failed")
            yield  # pragma: no cover

        with mock.patch.object(srv.ENGINE, "reply", boom), \
             mock.patch.object(srv, "web_search", lambda q, limit=4: ("fake", [SOURCE])):
            events = list(srv._reply_stream(srv.ChatRequest(
                messages=[srv.ChatMessage(role="user", content="hello there")], search=False,
            )))
        self.assertEqual(events[-1]["type"], "error")
        self.assertIn("generation failed", events[-1]["message"])


class StopTests(unittest.TestCase):
    def test_abort_ends_the_stream_and_waits_for_the_model_thread(self):
        engine = srv._Engine()
        calls = []

        class FakeStreamer:
            def end(self):
                calls.append("end")

        class FakeThread:
            def join(self, timeout=None):
                calls.append(("join", timeout))

        engine._streamer_obj = FakeStreamer()
        engine._thread = FakeThread()
        engine.abort()
        self.assertTrue(engine._stop.is_set())
        self.assertEqual(calls, ["end", ("join", None)])
        self.assertIsNone(engine._thread)
        self.assertIsNone(engine._streamer_obj)

    def test_the_model_slot_is_only_free_after_the_thread_ends(self):
        engine = srv._Engine()
        engine._busy.acquire()
        self.assertFalse(engine._busy.acquire(blocking=False))
        finishing = threading.Event()
        done = threading.Event()

        def model_thread():
            finishing.wait(2)
            engine._busy.release()
            done.set()

        threading.Thread(target=model_thread, daemon=True).start()
        self.assertFalse(done.wait(0.1))
        finishing.set()
        self.assertTrue(done.wait(2))
        self.assertTrue(engine._busy.acquire(blocking=False))


if __name__ == "__main__":
    unittest.main()
