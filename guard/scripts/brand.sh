GUARD_NAME="${GUARD_NAME:-IT Support Guard}"
GUARD_ID="${GUARD_ID:-org.example.itsupport.guard}"
GUARD_PRODUCT="${GUARD_PRODUCT:-IT Support}"
GUARD_HELPER_NAME="${GUARD_HELPER_NAME:-IT Support}"
GUARD_COMPANY="${GUARD_COMPANY:-IT Support}"
GUARD_AGENT_NAME="${GUARD_AGENT_NAME:-}"

guard_refuse() {
  echo "$1" >&2
  exit 2
}

guard_check_brand() {
  local LC_ALL=C
  local name='^[A-Za-z][A-Za-z0-9]*( [A-Za-z0-9]+)*$'
  local id='^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$'
  local agent='^[A-Za-z0-9]*$'
  local value
  [[ "$GUARD_NAME" =~ $name ]] || guard_refuse "GUARD_NAME takes letters, digits and single spaces"
  [[ "$GUARD_ID" =~ $id ]] || guard_refuse "GUARD_ID takes a reverse domain name such as org.example.guard"
  [[ "$GUARD_AGENT_NAME" =~ $agent ]] || guard_refuse "GUARD_AGENT_NAME takes letters and digits"
  for value in "$GUARD_PRODUCT" "$GUARD_HELPER_NAME" "$GUARD_COMPANY"; do
    case "$value" in
      *\"* | *\'* | *\\* | *'|'* | *'&'* | *'<'* | *'>'* | *';'* | *','* | *'%'* | *'/'* | *'$'* | *'`'* | *'@'*)
        guard_refuse "a guard name has a character the build cannot carry: $value"
        ;;
    esac
  done
}

guard_check_brand

guard_ldflags=""
for guard_pair in "Name=$GUARD_NAME" "ID=$GUARD_ID" "Product=$GUARD_PRODUCT" "HelperName=$GUARD_HELPER_NAME" "Company=$GUARD_COMPANY" "AgentName=$GUARD_AGENT_NAME"; do
  guard_ldflags="$guard_ldflags -X 'github.com/arvoreeducacao-oss/it-support/guard/internal/brand.$guard_pair'"
done

guard_identity() {
  go run -ldflags "$guard_ldflags" ./cmd/guard identity "$1"
}

guard_value() {
  printf '%s\n' "$1" | sed -n "s/^$2=//p"
}
