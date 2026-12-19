// Captures raw Float32 PCM from the microphone (lossless, no compression).
class NCXRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(4096);
    this.n = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') {
        this.port.postMessage({ flushed: this.buf.slice(0, this.n) });
        this.n = 0;
      }
    };
  }
  process(inputs) {
    const input = inputs[0];
    if (input && input.length) {
      const L = input[0];
      const R = input[1];
      for (let i = 0; i < L.length; i++) {
        // Down-mix to mono if the device delivers stereo.
        this.buf[this.n++] = R ? (L[i] + R[i]) * 0.5 : L[i];
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf);
          this.buf = new Float32Array(4096);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('ncx-recorder', NCXRecorderProcessor);
