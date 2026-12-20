# 데모 데이터를 앱 저장소(Capacitor Preferences) 형식으로 변환
#   ios     → simctl defaults write 명령 (UserDefaults, 키 앞에 "CapacitorStorage.")
#   android → SharedPreferences XML (파일명 CapacitorStorage.xml)
import json, sys, shlex
from xml.sax.saxutils import escape
mode, out = sys.argv[1], sys.argv[2]
seed = json.load(open(__file__.rsplit("/", 1)[0] + "/demo-seed.json", encoding="utf-8"))
P = "drover:data:"
items = [(P + k, json.dumps(v, ensure_ascii=False)) for k, v in seed.items()]
with open(out, "w", encoding="utf-8") as f:
    if mode == "ios":
        for k, v in items:
            f.write(f'xcrun simctl spawn "$UDID" defaults write com.deardrover.app {shlex.quote("CapacitorStorage." + k)} -string {shlex.quote(v)}\n')
    else:
        f.write("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n")
        for k, v in items:
            f.write(f'    <string name="{escape(k)}">{escape(v)}</string>\n')
        f.write("</map>\n")
print(open(out, encoding="utf-8").read())
