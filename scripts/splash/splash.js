/* global document, window */
const scenes = [
  { id: "bay", sky: "#76518b", horizon: "#ff926d", light: "#ffdf9a", radius: 53 },
  { id: "summit", sky: "#385490", horizon: "#93e6ec", light: "#e7ffff", radius: 29 },
  { id: "city", sky: "#ac467d", horizon: "#ffb375", light: "#fff2bb", radius: 45 },
];
const scene = scenes[Math.floor(Math.random() * scenes.length)];
for (const { id } of scenes) {
  if (id !== scene.id) document.getElementById(id).remove();
}
const landscape = document.getElementById("landscape");
landscape.style.setProperty("--sky", scene.sky);
landscape.style.setProperty("--horizon", scene.horizon);
landscape.style.setProperty("--light", scene.light);
document.getElementById("sun").setAttribute("r", scene.radius);

// Draw the stars and the widening reflection once, without an animation loop.
let stars = "";
let water = "";
for (let i = 0; i < 72; i++) {
  stars += `M${Math.random() * 400} ${Math.random() * 130}h0`;
  const x = 226 + (Math.random() - .5) * (16 + i * 1.5);
  const width = 2 + Math.random() * 35;
  water += `M${x - width / 2} ${225 + i}h${width}`;
}
document.getElementById("stars").setAttribute("d", stars);
document.getElementById("water").setAttribute("d", water);

const desktop = window.ravenDesktop;
document.getElementById("minimize").onclick = () => desktop.minimize();
document.getElementById("maximize").onclick = () => desktop.toggleMaximize();
document.getElementById("close").onclick = () => desktop.close();
