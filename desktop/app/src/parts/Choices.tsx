import { CheckIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import "./menu.css"

interface ChoicesProps {
  label: string
  value: string
  options: readonly string[]
  onChange: (value: string) => void
}

// A part of a menu in which one option is chosen.
export const Choices = ({ label, value, options, onChange }: ChoicesProps) => (
  <Menu.RadioGroup value={value} onValueChange={onChange}>
    <Menu.GroupLabel className="popup-label">{label}</Menu.GroupLabel>
    {options.map((option) => (
      <Menu.RadioItem key={option} value={option} className="menu-item" closeOnClick>
        {option}<Menu.RadioItemIndicator className="menu-check"><CheckIcon /></Menu.RadioItemIndicator>
      </Menu.RadioItem>
    ))}
  </Menu.RadioGroup>
)
