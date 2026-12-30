'use strict';
const {LineEndings,normalizedLines} = require('../../src/remote/endings');
const {digest} = require('../../src/access/storage');

const model = text => text.replace(/\r\n?/g, '\n');
const count = text => (text.match(/\n/g) || []).length;
function edit(start, end, text, offset = 0) {
  return {range:{start:{line:start},end:{line:end}},rangeOffset:offset,text};
}
const whole = (before,after) => edit(0,count(before),after);

describe('T20: preserving mixed endings outside editor changes', () => {
  const raw = 'first\r\nвторой\nthird\r\nlast';
  const visible = model(raw);

  test.each(['é\r\nline\rmore\n','Привет\r\n世界\r🌊\nend','\ud800\r\n\udfff'])(
    'normalization keeps the non-EOL UTF-16 code units intact',source=>{
      expect(normalizedLines(source)).toBe(model(source));
      expect(new LineEndings(source).restore(model(source))).toBe(source);
    });

  test('a formatter adds a heading and changes indentation on another line', () => {
    const bytes = 'heading\n'+raw.replace('third','  third');
    const eol = new LineEndings(raw,visible);
    eol.update([whole(visible,model(bytes))],undefined,()=>model(bytes));
    expect(eol.restore(model(bytes))).toBe(bytes);
    eol.update([whole(model(bytes),visible)],'undo');
    expect(eol.restore(visible)).toBe(raw);
    eol.update([whole(visible,model(bytes))],'redo');
    expect(eol.restore(model(bytes))).toBe(bytes);
  });

  test('interior lines survive a header and footer added in one whole-document replacement', () => {
    const text='header\n'+raw+'\nfooter';
    const eol=new LineEndings(raw);
    eol.update([whole(visible,model(text))]);
    expect(eol.restore(model(text))).toBe(text);
    expect(new LineEndings(raw,model(text)).restore(model(text))).toBe(text);
  });

  test('formatting and Hot Exit can shift lines without changing the total line count', () => {
    const revised='new\n'+raw.slice(0,raw.indexOf('third'))+'third';
    expect(new LineEndings(raw,model(revised)).restore(model(revised))).toBe(revised);
    const eol=new LineEndings(raw,visible);
    eol.update([whole(visible,model(revised))],undefined,()=>model(revised));
    expect(eol.restore(model(revised))).toBe(revised);
  });

  test('Undo of a deletion spanning 4200 original separators', () => {
    const source='a\r\nb\nc\n'.repeat(1400)+'tail', text=model(source);
    const eol=new LineEndings(source,text);
    eol.update([edit(0,4200,'')]);
    eol.update([edit(0,0,text.slice(0,-4))],'undo');
    expect(digest(eol.restore(text))).toBe(digest(source));
  });

  test('more than 65 separate deletions with interleaved local saves, undo and redo', () => {
    const lines=Array.from({length:155},(_,i)=>'line '+i+(i%3?'\n':'\r\n'));
    const bytes=lines.join('')+'last', eol=new LineEndings(bytes,model(bytes));
    for(let i=0;i<lines.length;i++) {
      eol.update([edit(0,1,'')]);
      if(i%10===0)expect(eol.restore(model(lines.slice(i+1).join('')+'last'))).toBe(lines.slice(i+1).join('')+'last');
    }
    for(let i=lines.length-1;i>=0;i--){
      const current=lines.slice(i).join('')+'last';
      eol.update([edit(0,0,model(lines[i]))],'undo',()=>model(current));
      expect(eol.restore(model(current))).toBe(current);
    }
    eol.update([edit(0,1,'')],'redo');
    expect(eol.restore(model(bytes.slice(lines[0].length)))).toBe(bytes.slice(lines[0].length));
  });

  test('editing characters does not reread the entire document', () => {
    const current=jest.fn(), eol=new LineEndings(raw,visible);
    for(let i=0;i<500;i++)eol.update([edit(1,1,'x',7)],undefined,current);
    expect(current).not.toHaveBeenCalled();
    expect(eol.restore(visible.replace('второй','новый'))).toBe(raw.replace('второй','новый'));
  });

  test('partial Undo among indistinguishable repeated lines does not shift untouched lines', () => {
    const bytes='x\r\nx\nx\r\nx\nend';
    const eol=new LineEndings(bytes,model(bytes));
    eol.update([edit(3,4,'')]);
    eol.update([edit(2,3,'')]);
    eol.update([edit(2,2,'x\n')],'undo',()=> 'x\nx\nx\nend');
    expect(eol.restore('x\nx\nx\nend')).toBe('x\r\nx\nx\r\nend');
    eol.update([edit(2,3,'')],'redo');
    expect(eol.restore('x\nx\nend')).toBe('x\r\nx\nend');
  });

  test('restoring all original lines remains exact after the separator-history budget is exhausted',()=>{
    const source='x\r\nx\n'.repeat(2500)+'end', eol=new LineEndings(source);
    for(let i=5000;i>0;i--)eol.update([edit(i-1,i,'')]);
    for(let i=0;i<5000;i++)eol.update([edit(i,i,'x\n')],'undo');
    expect(eol.restore(model(source))).toBe(source);
  });

  test('a single structural deletion larger than the separator-history budget is reversible',()=>{
    const source='\r\n\n'.repeat(400000)+'end',visible='\n\n'.repeat(400000)+'end';
    const eol=new LineEndings(source,visible);
    eol.update([edit(0,800000,'')]);
    eol.update([edit(0,0,visible.slice(0,-3))],'undo');
    expect(digest(eol.restore(visible))).toBe(digest(source));
  });

  test('one change event can replace separate ranges without remapping a prior insertion', () => {
    const eol=new LineEndings(raw,visible);
    eol.update([edit(1,1,'insertion\n',6)]);
    const next='new A\ninsertion\nвторой\nnew C\nlast';
    eol.update([edit(3,4,'new C\n',24),edit(0,1,'new A\n')],undefined,()=>next);
    expect(eol.restore(next)).toBe('new A\r\ninsertion\nвторой\nnew C\r\nlast');
  });

  test('a change set with thousands of cursors keeps the untouched line ends', () => {
    const source='a\r\nb\n'.repeat(20000)+'end';
    const eol=new LineEndings(source);
    const changes=Array.from({length:20000},(_,i)=>edit(2*i,2*i,'+\n',4*i));
    eol.update(changes.reverse());
    const expected='+\na\r\nb\n'.repeat(20000)+'end';
    expect(digest(eol.restore(model(expected)))).toBe(digest(expected));
  });
});
