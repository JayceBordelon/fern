// The shapes Fern is drawn from, shared by the animation here and the still diagrams in ../src/diagrams.
export const n = v => String(Math.round(v * 100) / 100);
export const esc = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// A path is a list of points. A point can carry the arc that leads to it.
export const pt = (x, y, r = 0, sweep = 0) => ({x, y, r, sweep});
export const same = (a, b) => a.x === b.x && a.y === b.y;
export const back = path => path.map((_, i) => {
  const {x, y} = path.at(-1 - i), {r, sweep} = i ? path.at(-i) : pt();
  return pt(x, y, r, 1 - sweep);
});
// Two straight lines meet in a round corner. A path never runs past its turn and back.
export function draw(points, corner = 9) {
  const path = points.filter((p, i) => !i || !same(p, points[i - 1])).filter((b, i, all) => {
    const a = all[i - 1], c = all[i + 1];
    return !a || !c || b.r || c.r || (b.x - a.x) * (c.y - b.y) !== (b.y - a.y) * (c.x - b.x) || (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y) > 0;
  });
  let d = `M${n(path[0].x)} ${n(path[0].y)}`;
  for (let i = 1; i < path.length; i++) {
    const [a, b, c] = [path[i - 1], path[i], path[i + 1]];
    if (b.r) { d += `A${n(b.r)} ${n(b.r)} 0 0 ${b.sweep} ${n(b.x)} ${n(b.y)}`; continue; }
    const u = [b.x - a.x, b.y - a.y], v = c && !c.r ? [c.x - b.x, c.y - b.y] : [0, 0];
    const lu = Math.hypot(...u), lv = Math.hypot(...v), cross = u[0] * v[1] - u[1] * v[0];
    if (Math.abs(cross) < 1e-6) { d += `L${n(b.x)} ${n(b.y)}`; continue; }
    const q = Math.min(corner, lu / 2, lv / 2);
    d += `L${n(b.x - u[0] / lu * q)} ${n(b.y - u[1] / lu * q)}A${n(q)} ${n(q)} 0 0 ${cross > 0 ? 1 : 0} ${n(b.x + v[0] / lv * q)} ${n(b.y + v[1] / lv * q)}`;
  }
  return d;
}

// The top of a stem at x, y curls over to the right, or to the left with way -1. The head of the agent sits in its heart.
export const curl = (x, y, way = 1) => [pt(x, y), pt(x + 23 * way, y - 23, 23, +(way > 0)), pt(x + 44 * way, y - 2, 21, +(way > 0)), pt(x + 26 * way, y + 16, 18, +(way > 0))];
export const heart = (x, y, way = 1) => pt(x + 23.5 * way, y - 1);

export const LEAF = "M0 0Q-6.04-8.34-16.3-7.6Q-10.27.73 0 0Z";
// A leaf on the way of a message. It points up, the way the line goes.
export const BLADE = "M0 0Q-.6-6.7 6.7-7.2Q7.3-.5 0 0Z";
export const SEED = "M0 6.5Q-6.6 3-4.4-5.6Q5.6-4.6 6 1.4Q5.4 6 0 6.5Z";
// The shapes of assets/fern-mark.svg. The mark is the f of the name, so it never stands beside the word "fern".
export const MARK = '<path d="M24 53.5V21A12.5 12.5 0 0 1 36.5 8.5A8.5 8.5 0 0 1 45 17A5 5 0 0 1 40 21.2" fill="none" stroke="currentColor" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M24 31.5Q18.5 20.41 7.74 26.53Q13.24 37.62 24 31.5ZM24 31.5Q32.25 39.7 40.5 31.5Q32.25 23.3 24 31.5ZM24 41.5Q20.28 32.02 11.02 36.26Q14.74 45.74 24 41.5ZM24 50.5Q21.03 42.4 13.14 45.89Q16.11 53.99 24 50.5Z" fill="currentColor"/>' +
  '<circle cx="40" cy="21.2" r="4.4" fill="#C8A66B"/>';
// A waiting task is a seed, a working one a curled fern and a finished one a full frond, the icons of the app (desktop/ui/marks.js).
export const GLYPHS = {
  done: '<path d="M12 21.5V6"/><path class="leaf-shape" d="M12 7.5Q8.8 4.8 12 1.5 15.2 4.8 12 7.5ZM12 13Q10.6 7.3 4.6 7.6 6.3 13.3 12 13ZM12 13Q13.4 7.3 19.4 7.6 17.7 13.3 12 13ZM12 19Q10.3 12.7 3.2 13.3 5.3 19.3 12 19ZM12 19Q13.7 12.7 20.8 13.3 18.7 19.3 12 19Z"/>',
  work: '<path d="M6 21V11.5A7.5 7.5 0 0 1 13.5 4a5.2 5.2 0 0 1 5.2 5.2 4.2 4.2 0 0 1-4.2 4.2 3 3 0 0 1-3-3 1.9 1.9 0 0 1 1.9-1.8"/>',
  seed: '<path class="leaf-shape" d="M11 19.5Q3.4 15.4 5.9 5.5Q17.4 6.7 17.9 13.6Q17.2 18.9 11 19.5Z"/>',
};
