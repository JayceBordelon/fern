import type { AgentState } from "../lib/words"
import "./sign.css"

// How an agent, a tool call or a step stands. It is only to be seen, so whatever did not go as planned also has a word beside it.
export const Sign = ({ state, share }: { state: AgentState; share?: number }) => <span className="sign" data-state={state} style={{ "--share": share }} />

// What runs right now, printed a character at a time.
export const Printed = ({ text }: { text: string }) => <span key={text} className="printed" style={{ "--length": text.length }}><span className="cut">{text}</span></span>
