import "react"

// Styles can set the properties that the style sheets define.
declare module "react" {
  interface CSSProperties {
    [property: `--${string}`]: string | number | undefined
  }
}
