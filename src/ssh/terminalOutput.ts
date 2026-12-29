import { StringDecoder } from 'string_decoder';

// Emit complete display sequences only. In particular OSC 0/2 (title), OSC 8
// (hyperlinks), OSC 52 (clipboard), OSC 633 (shell integration) and DCS never
// reach the local emulator. String payloads are discarded without buffering.
export class TerminalOutput {
  private readonly decoder = new StringDecoder('utf8');
  private state: 'text' | 'escape' | 'string' | 'terminator' | 'charset' | 'csi' = 'text';
  private sequence = '';

  write(bytes: Buffer): string {
    let output = '';
    for (const ch of this.decoder.write(bytes)) {
      if (this.state === 'string' || this.state === 'terminator') {
        if (ch === '\x07' || ch === '\x9c' || (this.state === 'terminator' && ch === '\\')) {
          this.state = 'text';
        } else {
          this.state = ch === '\x1b' ? 'terminator' : 'string';
        }
        continue;
      }
      if (ch === '\x1b') {
        this.state = 'escape';
      } else if ('\x90\x98\x9d\x9e\x9f'.includes(ch)) {
        this.state = 'string';
      } else if (ch === '\x9b' || (this.state === 'escape' && ch === '[')) {
        this.sequence = '';
        this.state = 'csi';
      } else if (this.state === 'escape') {
        if (']PX^_k'.includes(ch)) {
          this.state = 'string';
        } else if ('()*+'.includes(ch)) {
          this.sequence = ch;
          this.state = 'charset';
        } else {
          if ('78DEHM=>'.includes(ch)) output += '\x1b' + ch;
          this.state = 'text';
        }
      } else if (this.state === 'charset') {
        if ('0AB'.includes(ch)) output += '\x1b' + this.sequence + ch;
        this.state = 'text';
      } else if (this.state === 'csi') {
        if (ch >= '@' && ch <= '~') {
          if ('@ABCDEFGHIJKLMPSTXZabdefghlmqrsu'.includes(ch) &&
              /^[?]?[0-9;:]* ?$/.test(this.sequence)) {
            output += '\x1b[' + this.sequence + ch;
          }
          this.state = 'text';
        } else if (this.sequence.length < 128) {
          this.sequence += ch;
        } else {
          this.state = 'text';
        }
      } else if ('\r\n\b\t'.includes(ch) || !/\p{Cc}/u.test(ch)) {
        output += ch;
      }
    }
    return output;
  }
}
