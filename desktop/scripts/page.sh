# Sourced by the build scripts. FERN_DESKTOP_UI=react builds the page in app/ and ships it instead of ui/.
page=
case ${FERN_DESKTOP_UI:-} in
  "") ;;
  react)
    npm ci --prefix app --ignore-scripts >&2
    npm run --prefix app build >&2
    page='"build":{"frontendDist":"../app/dist"}'
    ;;
  *) echo "FERN_DESKTOP_UI can only be react" >&2; exit 1 ;;
esac
