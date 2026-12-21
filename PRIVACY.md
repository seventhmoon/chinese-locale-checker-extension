# Privacy Policy — Corrector Ai — Chinese & Cantonese Checker

**Last Updated:** 2026-12-07

## Overview: 100% Local Processing

**Corrector Ai — Chinese & Cantonese Checker** ("Corrector Ai") is a strictly local, offline-capable Chrome browser extension. It does **not** collect, store off-device, sell, or transmit any personal data, browsing history, or website content.

## What Data We Handle

- **Text Proofreading (Transient On-Device Processing Only)**: When you type in an editable web text field, select text via the context menu, or paste text into the Side Panel Workbench, that text is evaluated transiently in local memory on your device solely to highlight spelling, orthography, regional vocabulary, and grammar issues. Your text **never leaves your device**.
- **User Preferences (Local Device Storage Only)**: Your extension settings—selected Chinese/Cantonese regional profile, normative standard (UI vs. Official), written register, Gemini Nano toggle, paused website hostnames, and personal ignored words—are stored exclusively on your own computer in `chrome.storage.local`. Corrector Ai does **not** use `chrome.storage.sync`, so your preferences and ignored words are never uploaded or synced to external servers.

## How On-Device AI Works

When using **Nano Only** or **Rules + Nano** engine modes, contextual grammar and homophone checks run locally on your computer's own hardware through Chrome's built-in on-device Gemini Nano model (`LanguageModel`). Corrector Ai requires no API keys and sends zero prompts or text to cloud AI endpoints.

## User-Initiated Issue Reporting

If you click a **Report** / **Report Issue** button to report a false positive, localization mistake, or bug, your browser opens a new tab to GitHub's issue form (`github.com/seventhmoon/chinese-locale-checker-extension/issues/new`) with prefilled diagnostic fields and a short local excerpt so you can review, edit, or redact everything before choosing whether to submit. Nothing is ever sent automatically or in the background.

## Network Isolation & Zero Third-Party Services

- Corrector Ai makes **zero external HTTP, HTTPS, or WebSocket requests**.
- `manifest.json` declares no external `host_permissions` and enforces a strict Content Security Policy (`script-src 'self'; object-src 'self'; connect-src 'self';`).
- This extension uses **no** third-party services, analytics, telemetry, cookies, crash reporters, or advertising SDKs.

## Data Sharing & Limited Use Disclosure

- User data is **not** sold, rented, or transferred to any third parties.
- User data is **not** used or transferred for purposes unrelated to the extension's single purpose of Chinese and Cantonese proofreading and localization.
- User data is **not** used or transferred to determine creditworthiness or for lending purposes.

## Data Retention & User Controls

- Local settings, paused hostnames, and personal ignored words remain solely on your device until you modify or remove them in the extension popup or Side Panel Workbench (**Ignored** tab).
- Uninstalling Corrector Ai from Chrome immediately and permanently deletes all locally stored extension settings and ignored words from your browser.

## Changes to This Policy

If our privacy practices ever change, we will update this document with a revised "Last Updated" date before releasing the corresponding extension update.

## Contact

For privacy inquiries or support, contact **Fung Lam** at `fung@androidfung.com` or open an issue at `https://github.com/seventhmoon/chinese-locale-checker-extension/issues`.
