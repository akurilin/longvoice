// AudioWorklet: downsample microphone audio to 16 kHz mono PCM16 and post
// 50 ms chunks (with their RMS level) to the main thread.
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0; // fractional read position carried across blocks
    this.acc = 0;
    this.accN = 0;
    this.chunk = new Int16Array(800); // 50 ms at 16 kHz
    this.n = 0;
    this.sumSq = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      // Box-filter decimation: average all input samples that fall into one output sample.
      this.acc += ch[i];
      this.accN++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = Math.max(-1, Math.min(1, this.acc / this.accN));
        this.acc = 0;
        this.accN = 0;
        this.chunk[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        this.sumSq += v * v;
        if (this.n === this.chunk.length) {
          const rms = Math.sqrt(this.sumSq / this.n);
          const out = this.chunk.slice(0);
          this.port.postMessage({ pcm: out.buffer, rms }, [out.buffer]);
          this.n = 0;
          this.sumSq = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);
