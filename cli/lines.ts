// Split only the new chunk so a long JSON line is joined once, when complete.
export class Lines {
  private parts: string[] = []

  push(chunk: string, emit: (line: string) => void) {
    let start = 0
    for (;;) {
      const end = chunk.indexOf('\n', start)
      if (end < 0) break
      const piece = chunk.slice(start, end)
      emit(this.parts.length ? this.finish() + piece : piece)
      start = end + 1
    }
    if (start < chunk.length) this.parts.push(chunk.slice(start))
  }

  finish() {
    const line = this.parts.join('')
    this.parts.length = 0
    return line
  }
}
