import { AlertDialog } from "@base-ui/react/alert-dialog"
import type { Confirmation } from "../state/app"
import type { Store } from "../state/store"
import { useStore } from "../state/use"
import "./confirm.css"

// Asks before something stops work or deletes something. The focus starts on the button that changes nothing.
export function Confirm({ store }: { store: Store<Confirmation | null> }) {
  const asked = useStore(store), close = () => store.set(null)
  return (
    <AlertDialog.Root open={!!asked} onOpenChange={close}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="veil" />
        {asked && (
          <AlertDialog.Popup className="popup confirm">
            <AlertDialog.Title className="confirm-title">{asked.title}</AlertDialog.Title>
            <AlertDialog.Description className="confirm-text">{asked.text}</AlertDialog.Description>
            <div className="confirm-acts">
              <AlertDialog.Close className="button">Cancel</AlertDialog.Close>
              <button type="button" className="button main" onClick={() => {
                close()
                asked.run()
              }}>{asked.act}</button>
            </div>
          </AlertDialog.Popup>
        )}
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}
