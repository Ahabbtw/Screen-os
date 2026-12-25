mkdir -p shots; n=0
shot() { n=$((n+1)); screencapture -x "shots/$(printf %02d $n)-$1.png"; }
sw_vers -productVersion; csrutil status; uname -m
APP=$(ls -d dist/mac*/Screen-os.app | head -1); [ "$(uname -m)" = arm64 ] && APP=dist/mac-arm64/Screen-os.app
cp -R "$APP" /Applications/; codesign -d -r- /Applications/Screen-os.app 2>&1 | tail -2
DB="/Library/Application Support/com.apple.TCC/TCC.db"
show() { sudo sqlite3 "$DB" "select service,client,auth_value,auth_reason,hex(csreq) from access where client like '%screen-os%' or client like '%icker%' or client like '%afari%' or client like '%github.Electron%'"; }
start() { open -a /Applications/Screen-os.app --args --remote-debugging-port=9333; sleep 5; }
node perm/server.js & 
echo "=== 1 fresh, no permission"; start; node perm/app.js fresh; shot fresh
node perm/app.js ask ask-permission; sleep 3; shot asked; show
echo "=== 2 granted the way System Settings does"
R=$(codesign -d -r- /Applications/Screen-os.app 2>&1 | sed -n 's/^.*designated => //p'); echo "$R" > r.txt; csreq -r- -b r.bin < r.txt; HEX=$(xxd -p r.bin | tr -d '\n')
osascript -e 'quit app "Screen-os"'; sleep 2; pkill -f "System Settings"
sudo sqlite3 "$DB" "insert or replace into access (service,client,client_type,auth_value,auth_reason,auth_version,csreq,indirect_object_identifier,flags) values ('kTCCServiceScreenCapture','com.ahabbtw.screen-os',0,2,4,1,X'$HEX','UNUSED',0)"; sudo killall tccd 2>/dev/null; show
start; node perm/app.js granted list-screens; sleep 2; shot granted
node perm/app.js relaunch relaunch; sleep 6; node perm/app.js afterrelaunch; shot relaunched
osascript -e 'quit app "Screen-os"'; sleep 1; pkill -x Screen-os; tccutil reset ScreenCapture com.ahabbtw.screen-os; show
echo "=== 3 system picker, no permission"
npx electron-builder --projectDir perm/picker --mac dir --publish never -c.appId=com.test.pickertest -c.mac.identity=- -c.electronVersion=$(node -p "require('electron/package.json').version") > picker.log 2>&1 || tail -5 picker.log
P=$(ls -d perm/picker/dist/mac*/*.app | head -1); echo "$P"; cp -R "$P" /Applications/
open -a "/Applications/Picker Test.app" --args --remote-debugging-port=9334; sleep 5; shot picker-open
node -e "
const { chromium } = require('playwright-core');
chromium.connectOverCDP('http://127.0.0.1:9334').then(async (b) => { const p = b.contexts()[0].pages()[0]; console.log('title', await p.title()); await p.click('#b'); setTimeout(() => process.exit(0), 1000); }).catch((e) => { console.log(e.message); process.exit(0); })"
sleep 3; shot picker-asked; cliclick m:400,400 w:500 m:500,500; sleep 1; shot picker-hover; cliclick c:500,500; sleep 4; shot picker-clicked; pkill -f "Picker Test"; show
echo "=== 4 Safari"
open -a Safari http://localhost:8123/safari; sleep 6; shot safari-open; cliclick c:500,400; sleep 3; shot safari-asked; show
sleep 2; kill %1; exit 0
