export const claudeDefault = "claude-opus-5-6"

// Compare only versions of the same model on the same harness. Legacy
// Desktop stored the preselected Astra route without a source marker.
function series(id) {
  return id.replace(/[\d.-]+/g,"")
}
const version = id => id.match(/\d+/g)?.map(Number) || [0]

export function defaultFor(models,saved) {
  let id = saved?.model
  if (typeof id !== "string" || !saved.revised && id === "gpt-6.3-astra") id = claudeDefault
  const current = models.find(m => m.id === id)
  let target = current
  if (!saved?.revised) {
    for (const model of models) {
      if (series(model.id) !== series(id) || current && current.harness !== model.harness) continue
      const [major,minor = 0] = version(model.id)
      const [old,patch = 0] = version(target?.id || id)
      if (major > old || major === old && minor > patch) target = model
    }
  }
  target ||= models.find(m => m.id === claudeDefault)
  if (!target) return null
  const effort = target.efforts.includes(saved?.effort) ? saved.effort : target.defaultEffort
  return {model:target.id,effort,revised:true}
}

export function fileRequest(href) {
  const suffix = /(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?::\d+)?)$/i.exec(href)
  if (!suffix) return {path:href}
  const request = {path:href.slice(0,suffix.index),line:Number(suffix[1] || suffix[3])}
  if (suffix[2]) request.endLine = Number(suffix[2])
  return request
}
