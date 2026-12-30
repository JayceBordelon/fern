import { CheckIcon, CopyIcon } from "@phosphor-icons/react"
import { useEffect, useState } from "react"
import { pageTimers } from "../../lib/clock"
import { Button } from "../../parts/Button"

// Copies a text, and says for a moment that it did.
export function Copy({ text, label, className = "bar-button" }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState<"" | "Copied" | "Not copied">("")
  useEffect(() => (copied ? pageTimers.later(1500, () => setCopied("")) : undefined), [copied])
  return (
    <>
      <span role="status" className="unseen">{copied}</span>
      <Button className={className} aria-label={label} onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied("Copied"), () => setCopied("Not copied"))}>
        {copied === "Copied" ? <CheckIcon /> : <CopyIcon />}{copied || "Copy"}
      </Button>
    </>
  )
}
