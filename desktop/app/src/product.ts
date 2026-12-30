// The only place that names the product. Everything the page shows takes it from here.
export const product = "Heldout"

// The daemon and the shell have kept the old name. This is for a sentence of theirs, never for the text of a model.
export const renamed = (text: string) => text.replace(/\bFern\b/g, product)
