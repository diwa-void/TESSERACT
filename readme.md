# TESSERACT

A lightweight, self-hosted web chat interface connected to `vikhyatk/moondream2` running on a Google Colab GPU.

## Why I Built This

I wanted a clean chat UI I actually control that talks to a fast, vision-capable open-source model on a Colab T4 GPU instead of relying on a closed hosted chat box or a slow text-only setup. The frontend stays dependency-free in plain HTML, CSS, and JavaScript, while multimodal inference runs in Colab and exposes a Cloudflare quick tunnel URL.

## Project Structure

- **Web UI (`index.html`, `styles.css`, `app.js`, `logo.png`, `logo-mark.png`)** — Adaptive single-page chat app with local thread history, optional Firebase cloud sync, file and vision-ready image attachments, browser voice dictation, keyless web search grounding, and a WebGL2 metallic paint hero logo.
- **Legal Pages (`privacy.html`, `terms.html`, `legal.css`)** — Standalone privacy policy and terms pages linked from the sidebar and sync modal.
- **Colab Backend (`colab_server.py`)** — FastAPI inference server running `vikhyatk/moondream2` on port `8000` with image (`image_base64`) and text support, paired with a Cloudflare quick tunnel for HTTPS access from the browser.
- **Python CLI & Test Scripts (`tesseract_client.py`, `cli_chat.py`, `test_client.py`)** — Lightweight terminal client and health/chat verification scripts using Python's standard library.

## Manual Setup & Usage

### 1. Start the Colab Backend
1. Open a Google Colab notebook with a GPU runtime (T4 works well).
2. Run `colab_server.py` and wait for the printed `https://*.trycloudflare.com` URL.

### 2. Run the Web UI Locally
1. Start a local static server in the project folder:
   ```bash
   python -m http.server 8080
   ```
2. Open `http://localhost:8080` in your browser.
3. Paste your Cloudflare tunnel URL into **Colab Tunnel URL** and click **Connect** until the top status pill switches to **Online**.
4. Type `@` and pick **Web search** (it inserts `@web `) to ground the next reply in live results from the backend's `/search` route.

### 3. Host on GitHub Pages or Vercel
1. Deploy or host the static frontend files over HTTPS.
2. Open the deployed URL and paste an `https://` tunnel URL in the sidebar (browsers block plain `http://` requests from HTTPS pages).

## Recent Changes

- Switched the backend and frontend from text-only `Qwen3` models to `vikhyatk/moondream2` with image attachment support.
- Updated the composer popup with a `GlideSelect`-style menu and removed unused model picker and effort/thinking controls.
- Preserved `localStorage` thread persistence when Firebase credentials are not configured.
