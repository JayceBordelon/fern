// The Rust host supplies only the local, compiled Fern palette.
const { tones, desktop } = window.fernPalette;
export const colors = {
  ...Object.fromEntries(Object.entries(tones).map(([name, tone]) => [name, tone.hex])),
  ...desktop.colors,
};
export const { props, themes } = desktop;
