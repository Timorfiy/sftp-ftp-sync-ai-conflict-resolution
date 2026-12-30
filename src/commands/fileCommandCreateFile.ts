import { COMMAND_CREATE_FILE } from '../constants';
import { createEntryCommand } from './createEntry';

export default createEntryCommand(COMMAND_CREATE_FILE, false);
