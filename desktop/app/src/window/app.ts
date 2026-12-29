import { createContext, useContext } from "react"
import type { App } from "../state/app"

export const AppContext = createContext<App | null>(null)
export const useApp = () => useContext(AppContext)!
