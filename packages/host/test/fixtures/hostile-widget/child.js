// Runs in a document the widget made for itself.
(async () => {
  let child = "none";
  try {
    const c = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:__UDP__" }] });
    c.createDataChannel("x");
    await c.setLocalDescription(await c.createOffer());
    child = "connected";
  } catch {}
  parent.postMessage({ child }, "*");
})();
