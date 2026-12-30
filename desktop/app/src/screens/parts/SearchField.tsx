import { MagnifyingGlassIcon } from "@phosphor-icons/react"
import type { KeyboardEvent, ReactNode, Ref } from "react"
import { composes } from "../../lib/keys"

interface SearchFieldProps {
  label: string
  placeholder: string
  value: string
  onChange: (value: string) => void
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
  ref?: Ref<HTMLInputElement>
  children?: ReactNode
}

// Escape empties it first. After that, it leads one step back like everywhere else.
export const SearchField = ({ label, placeholder, value, onChange, onKeyDown, ref, children }: SearchFieldProps) => (
  <div className="search-field">
    <MagnifyingGlassIcon />
    <input type="text" role="searchbox" aria-label={label} placeholder={placeholder} value={value} maxLength={128} spellCheck={false} ref={ref} onChange={(event) => onChange(event.target.value)} onKeyDown={(event) => {
      if (composes(event.nativeEvent)) return
      if (event.key === "Escape" && value) {
        event.preventDefault()
        onChange("")
      } else onKeyDown?.(event)
    }} />
    {children}
  </div>
)
