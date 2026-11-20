# AMOS Desktop

The Mac and Windows app for the hosted AMOS assistant. It is a thin client:
the assistant, its tools, approvals and spending all run on the platform. This
app signs in, holds one conversation, plays speech, shows documents, pages and
files, and signs approvals with a key that never leaves the computer.

Built with Tauri 2 (Rust core in `src-tauri/`, React interface in `src/`).

## Run

```sh
npm install
npm run tauri dev            # against https://app.amoslabs.com
AMOS_BASE_URL=http://localhost:3000 npm run tauri dev   # against a local platform
npm run tauri build          # AMOS.app / .dmg on a Mac, .msi / setup.exe on Windows
```

## How it talks to AMOS

- **Sign-in:** OAuth 2.1 with PKCE in the person's browser, via a one-time
  loopback callback. Sign-in also sends the public half of an Ed25519 approval
  key, which the consent screen binds to the person. Tokens and the key are in
  the OS keychain (Keychain on macOS, Credential Manager on Windows).
- **Conversation:** `POST /api/v1/companion/sessions` with `mode: conversation`,
  then the session socket. The socket runs in Rust so it can carry the sign-in
  header; it reconnects and resumes from the last event seen.
- **Microphone:** Hands-free listening detects speech locally, resamples clips to 24 kHz mono PCM and posts them to the hosted companion session. Speaking during playback interrupts the response.
- **Speech:** `response.audio` frames (24 kHz PCM) play as they arrive. Typing
  while AMOS is speaking stops playback and sends `playback.interrupted` with the
  last frame heard; **Stop** sends `response.cancel`.
- **Approvals:** request a challenge, sign its exact text, then approve or deny
  with the signature; the app then sends `approval.settled`.
- **Files:** attach with `POST .../files`; made files download from
  `GET .../files/{id}`.
- **Pages:** `display.present` with `render: sandboxed_frame` goes in an iframe
  with every sandbox permission off.

The current client requires the AMOS companion API for sign-in, speech and conversation. A standalone OpenAI-compatible model endpoint does not implement that API. Coding tools, shell execution and iPhone conversation sync are outside this build.
