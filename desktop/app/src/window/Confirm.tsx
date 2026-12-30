import { AlertDialog } from "@base-ui/react/alert-dialog"
import { useStore } from "../state/use"
import { useApp } from "./app"
import "./confirm.css"

// Asks before something stops work, deletes something or leads out of the app. The focus starts on the button that changes nothing.
export function Confirm() {
  const { confirmation, session: { memory } } = useApp(), own = useStore(confirmation), { question } = useStore(memory.state)
  const asked = own ? { title: own.title, text: own.text, choices: [{ label: own.act, choose: own.run }] } : question && { title: question.text, text: "", choices: question.choices }
  function close() {
    if (own) confirmation.set(null)
    else memory.dismiss()
  }
  return (
    <AlertDialog.Root open={!!asked} onOpenChange={close}>
      {asked && (
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className="veil" />
          <AlertDialog.Popup className="popup confirm">
            <AlertDialog.Title className="confirm-title">{asked.title}</AlertDialog.Title>
            {asked.text && <AlertDialog.Description className="confirm-text">{asked.text}</AlertDialog.Description>}
            <div className="confirm-acts">
              <AlertDialog.Close className="button">Cancel</AlertDialog.Close>
              {/* Several answers have the same weight. */}
              {asked.choices.map(({ label, choose }) => (
                <button key={label} type="button" className={asked.choices.length > 1 ? "button" : "button main"} onClick={() => {
                  close()
                  choose()
                }}>{label}</button>
              ))}
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      )}
    </AlertDialog.Root>
  )
}
