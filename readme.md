# TESSERACT

A self-hosted chat interface backed by `HuggingFaceTB/SmolVLM2-2.2B-Instruct` (vision) and a small text model for plain questions, running on a Google Colab GPU behind a Cloudflare tunnel.

## What it is

- **`index.html` / `app.js` / `styles.css`** — a single-page chat UI. No build step, no framework, no bundler.
- **`fonts/`** — self-hosted Figtree, Instrument Serif and JetBrains Mono, so the page needs no font CDN.
- **`vendor/`** — pdf.js and mammoth, used in the browser to read PDF and DOCX attachments. Nothing is uploaded for extraction; only the excerpts are sent.
- **`colab_server.py`** — one file you paste into a Colab cell. Installs what's missing, loads the models, serves FastAPI on port `8000`, and opens a quick tunnel that prints a public URL.
- **`test_server_units.py`** — unit tests for the pure backend helpers.
- **`tesseract_client.py` / `cli_chat.py` / `test_client.py`** — small Python clients for the same API.

## Run it

1. Open Colab, choose a **T4 GPU** runtime, and run `colab_server.py` in one cell.
2. Copy the `https://….trycloudflare.com` URL it prints.
3. Serve this folder (for example `python -m http.server 8080`) and open it, or host the static files anywhere.
4. Paste the URL into **Colab tunnel URL** in the sidebar and press **Connect**.

Re-running the cell is safe: an existing server on the port is reused instead of loading a second copy of the model.

### Optional Colab settings

| Variable | Effect |
| --- | --- |
| `TESSERACT_TOKEN` | Requires `X-TESSERACT-Token` on `/chat`, `/search` and `/stop`. Paste the same value into the sidebar's **Access token** field. |
| `TESSERACT_TEXT_MODEL` | Text model id (default `Qwen/Qwen2.5-3B-Instruct`). Set to `""` to answer text with the vision model only. |
| `TESSERACT_FAKE_MODEL=1` | Skip the GPU and return canned text, for UI testing. |
| `PORT` | Server port, default `8000`. |

## Cloud sync (optional)

Chats stay in the browser unless you connect a Firebase project. The Spark plan
needs no payment method, and its free Firestore quota is far more than one
person's chat history.

1. Create a project in the [Firebase console](https://console.firebase.google.com/) on the **Spark** plan.
2. Add a **Web app** (`</>`) and copy the `firebaseConfig` object it shows.
3. **Build → Authentication → Sign-in method → Email/Password → Enable.**
4. **Build → Firestore Database → Create database**, pick **Native mode** and a region, and start in production mode.
5. **Firestore → Rules**: paste [`firestore.rules`](./firestore.rules) and press **Publish**. The default rules deny every read and write, which the app reports as "Firestore is blocking this account".
6. Reload the page, press **Sync**, paste the `firebaseConfig` object and press **Connect Firebase**. No source edit is needed: the config is public and is kept in this browser's local storage.
7. Create an account in the same dialog. The first sign-in on a browser uploads the chats that only exist there, then keeps both sides in step.
8. **Second device:** press **Save firebase-config.js** in the same dialog and put the downloaded file next to `index.html`. Every device that loads the page then finds the project by itself — no pasting, no source edit. The app reads the config in this order: pasted in this browser, `firebase-config.js`, then the `FIREBASE_CONFIG` constant in `app.js`.

What the database holds:

| Path | Contents |
| --- | --- |
| `users/{uid}` | Account document: `uid`, email, verification flag, first seen, last seen. |
| `users/{uid}/threads/{threadId}` | One chat per document: title, timestamps and messages. |

Passwords are never written to the database. Firebase Authentication stores and
hashes them, and [`firestore.rules`](./firestore.rules) refuses any account
document containing a password field.

If the page is served from anywhere other than `localhost`, add that domain under
**Authentication → Settings → Authorized domains** or sign-in is rejected. Only
chat text syncs: attachments stay in IndexedDB, and the tunnel URL, access token
and theme never leave the browser.

## Behaviour

- **Web search is automatic.** Questions that look time-sensitive or factual get a search before the answer; the sources appear as chips under the reply. There is no command to type.
- **Answers stream** and are formatted as prose paragraphs, with lists only where the model actually used them.
- **Attachments stay** on the composer so follow-up questions keep the photo or document in context until you remove it with ×.
- **Photos are downscaled** to 1024px in the browser before upload; PDF, DOCX and text files are read in the browser and only relevant excerpts are sent.
- **Typing `@`** offers Photo and Documents, and `/` offers quick commands such as `/summarize`.
- **Dictation** uses the browser's speech recognition and writes words into the composer as you speak. Chrome and Edge support it; Firefox does not.
- **Appearance**: dark or light from the topbar switch or the collapsible sidebar panel, plus six accent colours (ice, violet, ember, mint, rose, sand), all remembered locally.

## Tests

```bash
python -m unittest test_server_units -v   # backend
bun test_cloud_units.mjs                  # cloud sync helpers
```

The Python tests run without a GPU, torch, or a model, and cover search parsing, the relevance gate, the search heuristic, prompt budgeting, image placement, the vision prompt wiring and the grounding block. The cloud tests run without a browser or a Firebase project and cover config parsing, auth error messages, the first-sign-in upload rules and the account document.

## History

- Replaced `moondream2` with SmolVLM2-2.2B-Instruct and added a separate text model for non-image turns.
- Added streaming answers, automatic source chips, an optional access token, and prompt budgeting.
- Moved to a softer neutral design with a floating sidebar, suggestion cards and self-hosted fonts; added six accent themes and live dictation.
