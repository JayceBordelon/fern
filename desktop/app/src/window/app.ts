import { createContext, useContext } from "react"
import type { App } from "../state/app"

export const AppContext = createContext<App | null>(null)

export function useApp() {
  const app = useContext(AppContext)
  if (!app) throw new Error("useApp works only inside of Window")
  return app
}
