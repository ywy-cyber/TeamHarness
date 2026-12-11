import {ensure} from '../infrastructure/config.mjs';

export class RunGeneration {
  constructor(storage) {
    this.storage = storage;
  }

  current() {
    return this.storage.read();
  }

  isCurrent(generation) {
    return generation === this.current();
  }

  requireCurrent(generation) {
    ensure(this.isCurrent(generation), 'control_stop', '此回合已被用户硬停止');
  }

  commit(generation, write) {
    return this.storage.transaction(() => {
      this.requireCurrent(generation);
      return write();
    });
  }

  stop(write) {
    return this.storage.transaction(() => {
      const next = this.current() + 1;
      this.storage.write(next);
      return write(next);
    });
  }
}
