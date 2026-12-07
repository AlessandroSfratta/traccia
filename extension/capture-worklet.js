// The AudioContext runs at 16 kHz. Leave the node's output silent: only the Italian voice is audible.
class SpeechCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = false;
    this.epoch = 0;
    this.clear();
    this.port.onmessage = ({ data }) => {
      if (data.epoch !== this.epoch) this.clear();
      this.epoch = data.epoch;
      this.enabled = data.playing;
    };
  }

  clear() {
    this.blocks = [];
    this.length = 0;
    this.quiet = 0;
    this.prefix = [];
    this.prefixLength = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!this.enabled || !channel?.length) return true;
    let power = 0;
    for (const sample of channel) power += sample * sample;
    const speech = power / channel.length > 0.00000625;
    const copy = Int16Array.from(channel, (sample) => Math.round(Math.max(-1, Math.min(1, sample)) * 32767));
    if (!speech && this.length === 0) {
      this.prefix.push(copy);
      this.prefixLength += copy.length;
      while (this.prefixLength > sampleRate * 0.15) this.prefixLength -= this.prefix.shift().length;
      return true;
    }
    if (this.length === 0) {
      this.blocks = this.prefix;
      this.length = this.prefixLength;
    }
    this.blocks.push(copy);
    this.length += copy.length;
    this.quiet = speech ? 0 : this.quiet + copy.length;
    if (
      this.length >= sampleRate * 8 ||
      (this.length >= sampleRate * 3 && this.quiet >= sampleRate * 0.35) ||
      this.quiet >= sampleRate * 0.9
    ) {
      const pcm = new Int16Array(this.length);
      let offset = 0;
      for (const block of this.blocks) {
        pcm.set(block, offset);
        offset += block.length;
      }
      this.port.postMessage({ epoch: this.epoch, pcm }, [pcm.buffer]);
      this.clear();
    }
    return true;
  }
}

registerProcessor('speech-capture', SpeechCapture);
