# TP-Link PTZ for Scrypted

Adds pan/tilt/zoom control to TP-Link VIGI cameras that are already in Scrypted through the ONVIF or RTSP plugin.

This is a standalone mixin plugin. It does **not** discover cameras, provide video, or add talkback. Use Scrypted's ONVIF/RTSP plugin for video first, then enable **TP-Link PTZ** on that camera.

The plugin uses the camera's local HTTPS JSON API (normally port 443) and the modern VIGI `ptz` commands.

## Tested cameras

| Camera | PTZ behaviour |
|---|---|
| VIGI C540-W | Pan/tilt, presets, tours, park, calibration. No optical zoom, no native home position. |

The C540-W capability was verified on firmware `2.2.3 Build 260624 Rel.34757n`.

## Requirements

- A TP-Link VIGI camera already added to Scrypted with working video.
- Local network access from Scrypted to the camera's HTTPS port, normally 443.
- The camera's local `admin` account. The VIGI local API normally requires admin.

The plugin accepts the camera's self-signed certificate. It does not disable or reconfigure the camera's TLS.

## Installation

```sh
cd scrypted-tplink-ptz
npm ci
npm run build
npx scrypted login SCRYPTED_HOST:10443
npm run scrypted-deploy -- SCRYPTED_HOST:10443
```

Replace `SCRYPTED_HOST:10443` with your Scrypted server address. After deployment, open the camera in Scrypted, open **Extensions** or **Mixins**, and enable **TP-Link PTZ**.
