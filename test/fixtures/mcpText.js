'use strict';
// A text-only consumer. No access to response.structuredContent.
function textReply(blocks) {
  const {dataBlock,...summary}=JSON.parse(blocks[0].text);
  if(dataBlock===undefined)return summary;
  if(dataBlock!==1 || blocks.length!==2 || blocks[1].type!=='text')throw Error('Missing MCP page block');
  const data=JSON.parse(blocks[dataBlock].text);
  for(const field of Object.keys(summary))if(Object.hasOwn(data,field))throw Error('Conflicting MCP text fields');
  return {...summary,...data};
}
module.exports={textReply};
