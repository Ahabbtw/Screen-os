# Screen-os

Shows your MacBook's screen, with sound, on a Windows PC over Wi-Fi. The PC only needs a web browser. No internet or account needed.

## Use it

1. Put the Mac and the PC on the same Wi-Fi.
2. Open Screen-os on the Mac. It shows an address, such as `192.168.1.20:8090`.
3. On the PC, type that address into Edge or Chrome and choose **View screen**.
4. On the Mac, check that the code matches and choose **Share screen**.

There is also a Windows app, which finds the Mac by itself. You don't need it.

## Install it on the Mac

You need macOS 13 or newer. Sound needs macOS 14.2 or newer.

1. Open the `.dmg` and drag Screen-os to **Applications**. Use `arm64` for M-series MacBooks and `x64` for Intel ones.
2. Open Screen-os. The app isn't registered with Apple, so macOS blocks it the first time. Go to **System Settings > Privacy & Security**, scroll down, and choose **Open Anyway**.
3. Allow **Screen & System Audio Recording** when the app asks, then reopen it.
4. Allow **Local Network** when macOS asks. If it also asks about incoming network connections, choose **Allow**.
5. The first time you share, macOS asks separately about recording system audio. Choose **Allow** to include the sound. The picture works either way.

If macOS says the app is damaged or won't offer **Open Anyway**, run this in Terminal and open the app again:

```bash
xattr -dr com.apple.quarantine /Applications/Screen-os.app
```

## If it doesn't work

- **macOS keeps asking for screen recording, even though it's allowed:** this can happen after updating, because macOS ties the permission to one exact copy of the app. Run this in Terminal on the Mac, open Screen-os from **Applications**, allow it once more, and choose **Quit & Reopen**.

  ```bash
  osascript -e 'quit app "Screen-os"'; tccutil reset All com.ahabbtw.screen-os
  ```

- **The PC's browser can't open the address:** check that both computers are on the same Wi-Fi, not one on a guest network, and turn off any VPN. On the Mac, look in **System Settings > Network > Firewall > Options** and make sure Screen-os isn't blocked. Many office, school and hotel networks stop computers from reaching each other. The next tip gets around that.
- **No shared Wi-Fi, or it's blocked:** on the PC, turn on **Settings > Network & internet > Mobile hotspot**, join that hotspot from the Mac, and use the new address the Mac shows.
- **The page opens but the video doesn't start:** on the Mac, turn on Screen-os under **System Settings > Privacy & Security > Local Network**. If it still fails, choose **Use basic mode**.
- **The picture stutters:** choose **Fastest** under Picture on the Mac, or use 5 GHz Wi-Fi.
- **Still stuck:** open **Connection check** in the app, choose **Copy details for help**, and include that text when you ask.

## Using a cable instead

- **USB-C to USB-C:** works by itself if the MacBook, the PC's port and the cable all support Thunderbolt or USB4. Most charging cables don't. The app uses the cable when there is one, and carries on over Wi-Fi if you unplug it.
- **HDMI:** the HDMI ports on both laptops only send video, so a plain cable can't work. With an HDMI-to-USB capture adapter on the PC, use the **HDMI adapter** tab in the Windows app.

## Privacy

- Nothing is captured until you choose **Share screen** on the Mac, and only one viewer can watch at a time.
- The picture and sound go straight from the Mac to the PC and are encrypted. Basic mode is not encrypted, so only use it on a network you trust.
- While the app is open, other devices on the same network can ask to watch. If you didn't ask, or the code doesn't match, choose **Don't share**.
- If the connection drops, the same PC can come back for five minutes without asking. After you choose **Stop sharing**, it has to ask again.

## Development

```bash
npm install
npm start              # Mac: shares. Windows: views.
npm test               # unit tests
npm run test:real      # shares this computer's real screen and watches it
npm run build:mac      # on a Mac
npm run build:win      # on Windows
```

`npm run test:e2e` joins two copies of the app through simulated Wi-Fi and cables. It needs Linux, root, Playwright with Chromium, Xvfb, PulseAudio, iproute2, iptables and the X11 utilities.

`Screen-os --report` prints what the app can see about its connections, then quits.
