# NCX Voice Recorder

A simple, installable web app (PWA) for recording voice in very high quality, made for iPhone 13 (works on any modern phone or computer).

## Features
- **Lossless capture**: raw 32-bit float PCM straight from the microphone at the device rate (48 kHz on iPhone). Noise suppression and auto gain are off by default for a natural sound (toggle in Settings).
- **Export**: WAV 24-bit or 16-bit, or MP3 up to 320 kbps (encoded on the phone, no upload needed).
- **Edit**: drag across the waveform to select, then **Trim** (keep the selection), **Delete part** (remove the selection) or **Split** at the playhead into part 1 and part 2. Undo is available.
- **Save**: on iPhone opens the share sheet → *Save to Files*. On a computer it downloads.
- **WhatsApp**: opens the share sheet with the audio file attached → pick WhatsApp. (On a computer: saves the file and opens WhatsApp Web.)
- **Drive**: uploads straight into a Google Drive folder (default `NCX Voice Recorder`) once a Client ID is set, otherwise uses the share sheet → *Drive*.
- Recordings are kept on the device (IndexedDB) and the app works offline.

## Put it on your iPhone
The microphone only works over **https**, so the folder must be hosted. Any static host works, for example:
- **GitHub Pages**: push this folder to a repo → Settings → Pages → deploy from branch.
- **Netlify Drop**: drag the folder onto https://app.netlify.com/drop.

Then on the iPhone: open the https link in **Safari** → **Share** → **Add to Home Screen**. It opens full-screen with the NCX icon.

Tip: keep the app open while recording; iOS pauses web apps in the background or when the screen locks.

## One-tap Google Drive upload (optional)
1. Go to https://console.cloud.google.com → create a project → enable **Google Drive API**.
2. *OAuth consent screen*: External, add yourself as a test user.
3. *Credentials* → **Create OAuth client ID** → *Web application* → add your site (e.g. `https://yourname.github.io`) under **Authorised JavaScript origins**.
4. Copy the Client ID into NCX → Settings → *Google OAuth Client ID*.

The app only asks for the `drive.file` permission, so it can see only the files and folder it creates itself.

## Files
`index.html`, `styles.css`, `app.js` (app), `recorder-worklet.js` (audio capture), `lame.min.js` (MP3 encoder, LGPL, see `LAMEJS-LICENSE.txt`), `sw.js` + `manifest.webmanifest` (install/offline), `icons/`.
