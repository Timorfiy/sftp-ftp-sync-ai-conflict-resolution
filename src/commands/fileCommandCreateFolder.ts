import { COMMAND_CREATE_FOLDER } from '../constants';
import { createEntryCommand } from './createEntry';

export default createEntryCommand(COMMAND_CREATE_FOLDER, true);
