import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { collectorService } from '../platform/CollectorService';

export default class EntryAbility extends UIAbility {
  onCreate(): void { collectorService.initialize(this.context.filesDir); }
  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index');
  }
  onForeground(): void { collectorService.sync(); }
  onDestroy(): void { collectorService.shutdown(); }
}
