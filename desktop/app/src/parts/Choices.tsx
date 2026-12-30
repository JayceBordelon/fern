import { CheckIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import "./menu.css"

export interface Option {
  value: string
  label: string
  // Why it cannot be chosen now.
  closed?: string | undefined
}

interface ChoicesProps {
  label: string
  value: string
  options: readonly Option[]
  onChange: (value: string) => void
  disabled?: boolean
}

// A part of a menu in which one option is chosen.
export const Choices = ({ label, value, options, onChange, disabled }: ChoicesProps) => (
  <Menu.RadioGroup value={value} onValueChange={onChange}>
    <Menu.GroupLabel className="popup-label">{label}</Menu.GroupLabel>
    {options.map((option) => (
      <Menu.RadioItem key={option.value} value={option.value} className="menu-item" closeOnClick disabled={disabled || !!option.closed}>
        {option.label}{option.closed && <span className="quiet small">{option.closed}</span>}<Menu.RadioItemIndicator className="menu-check"><CheckIcon /></Menu.RadioItemIndicator>
      </Menu.RadioItem>
    ))}
  </Menu.RadioGroup>
)
