import { COMMAND_LIST } from '../constants';
import { checkCommand } from './abstract/createCommand';
import { listAndDownload } from './listDownload';

export default checkCommand({
  id: COMMAND_LIST,
  handleCommand: () => listAndDownload(false),
});
