# Screen-os

Shows your MacBook's screen, with sound, on a Windows PC over a USB-C cable. No Wi-Fi, internet or account needed.

## Will it work with your computers?

**USB-C to USB-C** works when all three of these support Thunderbolt or USB4:

| | What you need | How to tell |
|---|---|---|
| MacBook | Any MacBook Air or Pro with USB-C, on macOS 13 or newer | The 12-inch MacBook and MacBook Neo don't have Thunderbolt |
| PC | Windows 10 or 11 with a Thunderbolt or USB4 USB-C port | A lightning bolt or "40" beside the port, or "USB4" or "Thunderbolt" in the specs |
| Cable | A Thunderbolt 3, 4 or 5 cable, or a USB4 cable | A lightning bolt or "40" on the plug. Most charging cables, including the one in the MacBook box, won't work |

**HDMI to HDMI** can't work directly. The HDMI ports on both laptops only send video, so neither one can receive it. With an HDMI-to-USB capture adapter on the PC, it works: open the **HDMI adapter** tab in the app. This also covers PCs without Thunderbolt or USB4.

## Use it

1. Open Screen-os on both computers.
2. Connect them with the cable. The first time can take up to a minute.
3. On the Mac, choose **Share screen**.

On the PC, double-click the picture or press F11 for full screen.

### First time on the Mac

1. The app isn't registered with Apple, so macOS blocks it at first. Try to open it once, then go to **System Settings > Privacy & Security** and choose **Open Anyway**.
2. Allow **Screen & System Audio Recording** when the app asks, then reopen it.
3. Allow **Local Network** when macOS asks. The cable counts as a local network.

Sound needs macOS 14.2 or newer.

### First time on the PC

Windows may say "Windows protected your PC". Choose **More info**, then **Run anyway**. If the firewall asks about Screen-os, either answer works.

## If it doesn't connect

Open **Cable check** at the bottom of the window on either computer.

- **Cable link: Not connected** on both: it's almost always the cable. Try one marked Thunderbolt or USB4, and try the other USB-C ports on the PC.
- **Connected on one side only**: on the Mac, make sure **System Settings > Network** lists **Thunderbolt Bridge**. On the PC, install the maker's Thunderbolt or USB4 driver.
- **Connected on both, but they don't find each other**: turn off any VPN. Then type the Mac's cable address, shown in its Cable check, into the one on the PC.
- **Still stuck**: choose **Copy details for help** and include that text when you ask.

## Privacy

- The app only uses the network adapter that the cable creates. It never sends the picture over Wi-Fi.
- Nothing is captured until you choose **Share screen** on the Mac. The video is encrypted.
- If the cable comes loose, the same PC reconnects by itself. After you stop sharing, it has to ask again.

## Development

```bash
npm install
npm start              # Mac: shares. Windows: views.
npm test               # unit tests
npm run build:mac      # on a Mac
npm run build:win      # on Windows
```

`npm run test:e2e` runs two real copies of the app joined by a simulated cable. It needs Linux, root, Playwright, Xvfb, PulseAudio, iproute2, iptables and the X11 utilities.

`Screen-os --report` prints what the app can see about the cable, then quits.
