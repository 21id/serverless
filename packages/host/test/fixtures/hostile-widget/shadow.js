// The same inside a module, whose names nobody outside can see.
function Document() {}
function Object() {}
let made = "none";
try {
  made = document.createElement("iframe").localName;
} catch {}
window.shadowed = typeof RTCPeerConnection === "function" ? "WebRTC" : made === "none" ? "ran" : made;
