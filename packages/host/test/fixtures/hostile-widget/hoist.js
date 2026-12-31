// Declarations of a script exist before its first line runs, so they would win over anything in front of it.
function Document() {}
function Element() {}
function HTMLTemplateElement() {}
function CustomElementRegistry() {}
window.hoisted = typeof RTCPeerConnection === "function" ? "WebRTC" : "ran";
