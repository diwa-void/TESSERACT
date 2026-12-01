TESSERACT - Open LLM Web UI & Colab Backend
===========================================

Overview
--------
TESSERACT is a browser-based chat interface (index.html, styles.css, app.js,
and logo.png) connected to an open-source Qwen3 model (such as Qwen3-0.6B
or Qwen3 1.7B) running on Google Colab via an HTTPS tunnel URL.

1. Run the Backend in Google Colab
----------------------------------
1. Open your TESSERACT backend notebook in Google Colab and select a GPU
   runtime (such as a T4 GPU).
2. Run the model-loading and server cells to start the backend API exposing
   /health and /chat endpoints.
3. Start an HTTPS tunnel (such as Cloudflare Tunnel) pointing to your local
   server port and copy the generated https://... tunnel URL.

2. Run the Web UI Locally
-----------------------
1. Open a terminal in the project folder and start a static local server:
   python -m http.server 8080
2. Open http://localhost:8080 in your browser.
3. Open the sidebar, paste your live HTTPS tunnel URL into the Tunnel URL
   field, and wait for the status indicator to show Online.

3. Run from GitHub Pages (Optional)
-----------------------------------
1. Ensure the repository is Public and GitHub Pages is enabled in
   Settings -> Pages (Branch: main, Folder: / (root)).
2. Open https://diwa-og.github.io/TESSERACT/ in your browser.
3. Enter your HTTPS tunnel URL in the sidebar (HTTP tunnel URLs are blocked
   on HTTPS pages).