export type Diagnostic = {
  key: string
  title: string
  script: string
  mac: string
  linux: string
}

export const DIAGNOSTICS: Diagnostic[] = [
  {
    key: 'internet',
    title: 'Internet and work sites',
    script: [
      '$targets = "google.com","slack.com","app.slack.com","meet.google.com"',
      '$hostsLines = @(Get-Content $env:windir\\System32\\drivers\\etc\\hosts -ErrorAction SilentlyContinue | ' +
        'Where-Object { $_ -and -not $_.TrimStart().StartsWith("#") })',
      'function Check($site) {',
      '  $ip = ""',
      '  try { $ip = ([System.Net.Dns]::GetHostAddresses($site) | Select-Object -First 1).IPAddressToString } catch { $ip = "did not resolve" }',
      '  $pinnedToNowhere = "^\\s*(0\\.0\\.0\\.0|127\\.0\\.0\\.1)\\s+(.*\\s)?" + [regex]::Escape($site) + "(\\s|$)"',
      '  $blocked = ($ip -in "0.0.0.0","127.0.0.1") -or [bool]($hostsLines -match $pinnedToNowhere)',
      '  [pscustomobject]@{ Site=$site; Resolves=$ip; BlockedLocally=$blocked }',
      '}',
      '$targets | ForEach-Object { Check $_ } | Format-Table -AutoSize | Out-String',
      '"(BlockedLocally means the hosts file on this PC points the site to 0.0.0.0 or 127.0.0.1)"',
    ].join('\n'),
    mac: [
      'for site in google.com slack.com app.slack.com meet.google.com; do',
      '  ip=$(/usr/bin/dscacheutil -q host -a name $site | /usr/bin/awk \'/ip_address/ { print $2; exit }\')',
      '  https=$(/usr/bin/curl -s -o /dev/null -m 8 -w \'%{http_code} in %{time_total}s\' https://$site || echo \'no answer\')',
      '  blocked=$(/usr/bin/awk -v s=$site \'$1 ~ /^(0\\.0\\.0\\.0|127\\.0\\.0\\.1)$/ { for (i = 2; i <= NF; i++) if ($i == s) f = 1 } END { print f ? "yes" : "no" }\' /etc/hosts)',
      '  echo "$site · resolves: ${ip:-did not resolve} · https: $https · blocked in hosts: $blocked"',
      'done',
      'echo \'(blocked in hosts means /etc/hosts on this Mac points the site to 0.0.0.0 or 127.0.0.1)\'',
    ].join('\n'),
    linux: [
      'for site in google.com slack.com app.slack.com meet.google.com; do',
      '  ip=$(getent ahostsv4 "$site" 2>/dev/null | awk \'NR == 1 { print $1 }\')',
      '  if command -v curl >/dev/null 2>&1; then https=$(curl -s -o /dev/null -m 8 -w \'%{http_code} in %{time_total}s\' "https://$site") || https=\'no answer\'',
      '  else https=$(wget -q -T 8 -t 1 -O /dev/null "https://$site" 2>/dev/null && echo answered || echo \'no answer\'); fi',
      '  blocked=$(awk -v s="$site" \'$1 ~ /^(0\\.0\\.0\\.0|127\\.0\\.0\\.1)$/ { for (i = 2; i <= NF; i++) if ($i == s) f = 1 } END { print f ? "yes" : "no" }\' /etc/hosts)',
      '  echo "$site · resolves: ${ip:-did not resolve} · https: $https · blocked in hosts: $blocked"',
      'done',
      'echo \'(blocked in hosts means /etc/hosts on this computer points the site to 0.0.0.0 or 127.0.0.1)\'',
    ].join('\n'),
  },
  {
    key: 'disk',
    title: 'Disk space',
    script:
      'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ' +
      'Select-Object DeviceID,@{n="FreeGB";e={[math]::Round($_.FreeSpace/1GB,1)}},' +
      '@{n="TotalGB";e={[math]::Round($_.Size/1GB,1)}} | Format-Table -AutoSize | Out-String',
    mac: '/bin/df -H / /System/Volumes/Data 2>/dev/null',
    linux: 'df -hlP -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs 2>/dev/null || df -hP /',
  },
  {
    key: 'memory',
    title: 'Memory and heavy programs',
    script: [
      '$os = Get-CimInstance Win32_OperatingSystem',
      '"Free RAM: {0} GB of {1} GB" -f [math]::Round($os.FreePhysicalMemory/1MB,1), [math]::Round($os.TotalVisibleMemorySize/1MB,1)',
      '"--- Top 5 programs by memory ---"',
      'Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 5 ' +
        'Name,@{n="MemoryMB";e={[math]::Round($_.WorkingSet64/1MB)}} | Format-Table -AutoSize | Out-String',
    ].join('\n'),
    mac: [
      'echo "Memory: $(( $(/usr/sbin/sysctl -n hw.memsize) / 1073741824 )) GB · $(/usr/bin/memory_pressure 2>/dev/null | /usr/bin/tail -1)"',
      'echo "Load (1, 5, 15 min): $(/usr/sbin/sysctl -n vm.loadavg) · CPUs: $(/usr/sbin/sysctl -n hw.ncpu) · $(/usr/bin/uptime | /usr/bin/sed \'s/.*up/up/\')"',
      'echo "Power: $(/usr/bin/pmset -g batt | /usr/bin/tail -1 | /usr/bin/sed \'s/^[[:space:]]*//\')"',
      '/usr/bin/pmset -g therm 2>/dev/null | /usr/bin/grep -i \'limit\'',
      'echo \'--- Top 5 programs by memory ---\'',
      '/bin/ps -Acmo rss=,comm= 2>/dev/null | /usr/bin/head -5 | /usr/bin/awk \'{ mb = int($1 / 1024); sub(/^[[:space:]]*[0-9]+[[:space:]]+/, ""); print mb " MB " $0 }\'',
      'echo \'--- Top 5 programs by CPU ---\'',
      '/bin/ps -Acro pcpu=,comm= 2>/dev/null | /usr/bin/head -5 | /usr/bin/awk \'{ p = $1; sub(/^[[:space:]]*[0-9.,]+[[:space:]]+/, ""); print p "% " $0 }\'',
    ].join('\n'),
    linux: [
      'awk \'/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } /^SwapTotal:/ { st = $2 } /^SwapFree:/ { sf = $2 } END { printf "Memory: %.1f GB available of %.1f GB · swap in use: %.1f GB of %.1f GB\\n", a / 1048576, t / 1048576, (st - sf) / 1048576, st / 1048576 }\' /proc/meminfo',
      'echo "Load (1, 5, 15 min): $(cut -d \' \' -f 1-3 /proc/loadavg) · CPUs: $(nproc 2>/dev/null || grep -c \'^processor\' /proc/cpuinfo) · $(uptime -p 2>/dev/null || uptime)"',
      'for battery in /sys/class/power_supply/BAT*; do [ -r "$battery/capacity" ] && echo "Battery: $(cat "$battery/capacity")% · $(cat "$battery/status" 2>/dev/null)"; done',
      'echo \'--- Top 5 programs by memory ---\'',
      'ps -eo rss=,comm= 2>/dev/null | sort -rn | head -n 5 | awk \'{ mb = int($1 / 1024); sub(/^[[:space:]]*[0-9]+[[:space:]]+/, ""); print mb " MB " $0 }\'',
      'echo \'--- Top 5 programs by CPU, average since each one started ---\'',
      'ps -eo pcpu=,comm= 2>/dev/null | sort -rn | head -n 5 | awk \'{ p = $1; sub(/^[[:space:]]*[0-9.,]+[[:space:]]+/, ""); print p "% " $0 }\'',
    ].join('\n'),
  },
  {
    key: 'programs',
    title: 'Installed programs',
    script:
      'Get-ItemProperty HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*, ' +
      'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | ' +
      'Where-Object DisplayName | Select-Object DisplayName,DisplayVersion | ' +
      'Sort-Object DisplayName -Unique | Format-Table -AutoSize | Out-String',
    mac: [
      'for app in /Applications/*.app; do',
      '  echo "$(/usr/bin/basename "$app" .app) $(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist" 2>/dev/null)"',
      'done',
    ].join('\n'),
    linux: [
      'echo \'--- Apps in the menu ---\'',
      'for app in /usr/share/applications/*.desktop /usr/local/share/applications/*.desktop /var/lib/snapd/desktop/applications/*.desktop /var/lib/flatpak/exports/share/applications/*.desktop /home/*/.local/share/applications/*.desktop; do',
      '  [ -f "$app" ] || continue',
      '  grep -qs -e \'^NoDisplay=true\' -e \'^Hidden=true\' "$app" && continue',
      '  sed -n \'s/^Name=//p\' "$app" | head -n 1',
      'done | sort -u',
      'if command -v snap >/dev/null 2>&1; then echo \'--- Snap ---\'; snap list 2>/dev/null | awk \'NR > 1 { print $1, $2 }\'; fi',
      'if command -v flatpak >/dev/null 2>&1; then echo \'--- Flatpak ---\'; flatpak list --app --columns=name,version 2>/dev/null; fi',
      'echo \'--- Packages ---\'',
      'for manager in dpkg-query rpm pacman; do',
      '  command -v "$manager" >/dev/null 2>&1 || continue',
      '  case $manager in',
      '    dpkg-query) label=apt; count=$(dpkg-query -W -f \'.\\n\' 2>/dev/null | wc -l) ;;',
      '    rpm) label=rpm; count=$(rpm -qa 2>/dev/null | wc -l) ;;',
      '    pacman) label=pacman; count=$(pacman -Q 2>/dev/null | wc -l) ;;',
      '  esac',
      '  if [ "$count" -gt 0 ]; then echo "$label: $count packages"; fi',
      'done',
    ].join('\n'),
  },
  {
    key: 'network',
    title: 'Network configuration',
    script: [
      '(ipconfig | Out-String)',
      '"--- Active entries in the hosts file ---"',
      'Get-Content $env:windir\\System32\\drivers\\etc\\hosts -ErrorAction SilentlyContinue | ' +
        'Where-Object { $_ -and -not $_.TrimStart().StartsWith("#") }',
    ].join('\n'),
    mac: [
      '/sbin/route -n get default 2>/dev/null | /usr/bin/grep -E \'gateway|interface\'',
      '/sbin/ifconfig | /usr/bin/awk \'/^[a-z]/ { iface = $1 } /inet / && $2 != "127.0.0.1" { print iface, $2 }\'',
      'echo \'--- DNS servers ---\'',
      '/usr/sbin/scutil --dns | /usr/bin/awk \'/nameserver/ { print $3 }\' | /usr/bin/sort -u',
      'echo \'--- Active entries in the hosts file ---\'',
      '/usr/bin/grep -v -E \'^[[:space:]]*(#|$)\' /etc/hosts',
    ].join('\n'),
    linux: [
      'ip route show default 2>/dev/null',
      'ip -brief address show 2>/dev/null | awk \'$1 != "lo"\'',
      'echo \'--- DNS servers ---\'',
      'if command -v resolvectl >/dev/null 2>&1; then resolvectl dns 2>/dev/null; fi',
      'grep -E \'^[[:space:]]*nameserver\' /etc/resolv.conf 2>/dev/null',
      'if command -v nmcli >/dev/null 2>&1; then echo \'--- Wi-Fi in use ---\'; nmcli -t -f ACTIVE,SSID,SIGNAL device wifi list --rescan no 2>/dev/null | grep \'^yes\'; fi',
      'echo \'--- Active entries in the hosts file ---\'',
      'grep -v -E \'^[[:space:]]*(#|$)\' /etc/hosts',
    ].join('\n'),
  },
  {
    key: 'updates',
    title: 'Latest Windows updates',
    script:
      'Get-HotFix | Sort-Object InstalledOn -Descending | Select-Object -First 5 ' +
      'HotFixID,InstalledOn | Format-Table -AutoSize | Out-String',
    mac: [
      '/usr/bin/sw_vers',
      'echo \'--- Latest installed updates ---\'',
      '/usr/sbin/softwareupdate --history 2>/dev/null | /usr/bin/awk \'NR <= 2 { print; next } { lines[NR] = $0 } END { for (i = (NR > 8 ? NR - 5 : 3); i <= NR; i++) print lines[i] }\'',
    ].join('\n'),
    linux: [
      '. /etc/os-release 2>/dev/null; echo "System: ${PRETTY_NAME:-$(uname -s)} · kernel $(uname -r)"',
      'for session in $(loginctl list-sessions --no-legend 2>/dev/null | awk \'{ print $1 }\'); do',
      '  loginctl show-session "$session" -p Name -p Type -p Class 2>/dev/null | awk -F= \'{ v[$1] = $2 } END { if (v["Class"] != "user" || v["Type"] == "tty") exit; print "Desktop session: " v["Name"] " on " v["Type"]; if (v["Type"] == "wayland") print "(on Wayland the remote screen does not open: the person must log in to an Xorg session)" }\'',
      'done',
      'if command -v apt-get >/dev/null 2>&1; then',
      '  echo "--- Pending updates (apt, package lists from $(date -r /var/lib/apt/lists \'+%Y-%m-%d %H:%M\' 2>/dev/null)) ---"',
      '  apt-get -s -o Debug::NoLocking=true upgrade 2>/dev/null | awk \'/^Inst/ { n++; if (/[Ss]ecurity/) s++ } END { print n + 0 " packages to update, " s + 0 " of them security" }\'',
      '  echo \'--- Latest installed updates ---\'',
      '  zcat -f /var/log/dpkg.log* 2>/dev/null | grep -E \'^[0-9-]+ [0-9:]+ (upgrade|install) \' | sort | tail -n 5 | awk \'{ print $1, $2, $3, $4, $6 }\'',
      'elif command -v dnf >/dev/null 2>&1; then',
      '  echo \'--- Pending updates (dnf, from its cache) ---\'',
      '  dnf -q -C check-update 2>/dev/null | awk \'NF == 3 { n++ } END { print n + 0 " packages to update" }\'',
      '  echo \'--- Latest installed updates ---\'',
      '  rpm -qa --last 2>/dev/null | head -n 5',
      'elif command -v pacman >/dev/null 2>&1; then',
      '  echo \'--- Latest installed updates ---\'',
      '  grep -E \'\\] (upgraded|installed) \' /var/log/pacman.log 2>/dev/null | tail -n 5',
      'fi',
      'if [ -f /var/run/reboot-required ]; then echo \'A restart is pending to finish updates.\'; fi',
    ].join('\n'),
  },
]

export function findDiagnostic(key: string): Diagnostic | undefined {
  return DIAGNOSTICS.find((d) => d.key === key)
}
