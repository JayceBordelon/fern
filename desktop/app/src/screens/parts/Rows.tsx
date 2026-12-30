// What the screens are made of: groups with a title, and rows with a name, one line about it and a control at the end.
import { CaretDownIcon } from "@phosphor-icons/react"
import { Menu } from "@base-ui/react/menu"
import { useId, type ReactNode } from "react"
import { Choices } from "../../parts/Choices"
import { Sign } from "../../parts/Sign"
import { Button } from "../../parts/Button"
import { placed } from "./placed"
import "./rows.css"

interface GroupProps {
  title: string
  note?: ReactNode
  // Stands at the end of the title.
  end?: ReactNode
  children: ReactNode
}

export function Group({ title, note, end, children }: GroupProps) {
  const id = useId()
  return (
    <section className="group" aria-labelledby={id}>
      <div className="group-top"><h2 id={id}>{title}</h2>{end && <span className="group-end">{end}</span>}</div>
      {note && <p className="group-note quiet">{note}</p>}
      {children}
    </section>
  )
}

interface RowProps {
  label: ReactNode
  // The id of the control that the label names.
  names?: string
  note?: ReactNode
  problem?: string
  children?: ReactNode
}

export const Row = ({ label, names, note, problem, children }: RowProps) => (
  <div className="row">
    <div className="row-text">
      {names ? <label htmlFor={names} id={names + "-name"}>{label}</label> : <span>{label}</span>}
      {note && <div className="quiet" id={names && names + "-note"}>{note}</div>}
      {problem && <Problem text={problem} />}
    </div>
    {children && <div className="row-end">{children}</div>}
  </div>
)

// What just happened. It is there from the start, or nobody would hear the first news.
export const Status = ({ text }: { text: string }) => <p role="status" className={text ? "news quiet" : "unseen"}>{text}</p>

export const Problem = ({ text, children }: { text: string; children?: ReactNode }) => (
  <div className="problem" role="alert"><Sign state="failed" /><span>{text}</span>{children}</div>
)

// Says something, with what can be done about it.
export const Strip = ({ text, children }: { text: string; children: ReactNode }) => (
  <div className="strip"><p>{text}</p><span className="strip-end">{children}</span></div>
)

// Text with commands in it, which stand between backticks.
export const Ticks = ({ text }: { text: string }) => placed(text.split("`")).map(({ item, place }) => (place % 2 ? <code key={place}>{item}</code> : item))

interface SwitchProps extends Omit<RowProps, "names" | "children"> {
  // Null until it is known. Until then there is no switch, because it would look like one that is off.
  value: boolean | null
  disabled?: boolean
  onChange: (value: boolean) => void
}

// A change that is on its way keeps the focus, so the switch is only marked as disabled.
export function Switch({ value, disabled = false, onChange, ...row }: SwitchProps) {
  const id = useId()
  return (
    <Row {...row} names={id}>
      {value !== null && (
        <Button id={id} role="switch" className="switch" aria-labelledby={id + "-name"} aria-checked={value} aria-disabled={disabled} aria-describedby={row.note ? id + "-note" : undefined}
          onClick={() => !disabled && onChange(!value)} />
      )}
    </Row>
  )
}

export type Options<Value extends string> = readonly (readonly [value: Value, text: string])[]

interface ChoiceProps<Value extends string> {
  label: string
  value: Value | null
  options: Options<Value>
  disabled?: boolean
  onChange: (value: Value) => void
}

// A few short options side by side.
export const Segments = <Value extends string>({ label, value, options, disabled = false, onChange }: ChoiceProps<Value>) => (
  <div className="segments" role="group" aria-label={label}>
    {options.map(([option, text]) => (
      <Button key={option} className="segment" aria-pressed={option === value} aria-disabled={disabled} onClick={() => !disabled && option !== value && onChange(option)}>{text}</Button>
    ))}
  </div>
)

// Longer options, or many of them, in a menu.
export function Pick<Value extends string>({ label, value, options, disabled = false, onChange }: ChoiceProps<Value>) {
  const chosen = options.find(([option]) => option === value)?.[1] ?? "Unknown"
  return (
    <Menu.Root modal={false} disabled={disabled}>
      <Menu.Trigger className="pick" aria-label={`${chosen}, ${label}`}>{chosen}<CaretDownIcon size={12} /></Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={6} className="above">
          <Menu.Popup className="popup menu">
            <Choices label={label} value={value ?? ""} options={options.map(([option, text]) => ({ value: option, label: text }))} onChange={(next) => {
              const found = options.find(([option]) => option === next)
              if (found) onChange(found[0])
            }} />
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}
