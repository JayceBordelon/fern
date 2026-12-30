# Sourced by the build scripts. Builds the page in app/, which ships. FERN_DESKTOP_UI=old ships the one in ui/ instead, whose
# window has a title bar.
page=
case ${FERN_DESKTOP_UI:-} in
  "")
    npm ci --prefix app --ignore-scripts >&2
    npm run --prefix app build >&2
    ;;
  old)
    page='"build":{"frontendDist":"../ui"},"app":{"windows":[{"label":"main","create":false,"title":"Fern","width":1160,"height":800,"minWidth":580,"minHeight":480,"dragDropEnabled":false}]}'
    ;;
  *) echo "FERN_DESKTOP_UI can only be old" >&2; exit 1 ;;
esac
