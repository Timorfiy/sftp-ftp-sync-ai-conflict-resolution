import { COMMAND_LIST_ALL } from '../constants';
import { checkCommand } from './abstract/createCommand';
import { listAndDownload } from './listDownload';

export default checkCommand({
  id: COMMAND_LIST_ALL,
  handleCommand: () => listAndDownload(true),
});
