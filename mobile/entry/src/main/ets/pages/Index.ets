import { collectorService, CaptureStatus } from '../platform/CollectorService';
import { BusinessError } from '@kit.BasicServicesKit';

@Entry
@Component
struct Index {
  @State endpoint: string = '';
  @State token: string = '';
  @State interval: string = '15';
  @State content: string = '';
  @State message: string = '';
  @State pending: number = 0;
  @State sent: number = 0;
  @State blocked: number = 0;
  @State captureLabel: string = '未开始';
  @State frames: number = 0;
  @State active: boolean = false;
  private timer: number = -1;

  aboutToAppear(): void {
    this.endpoint = collectorService.settings.endpoint;
    this.token = collectorService.settings.token;
    this.interval = collectorService.settings.intervalSeconds.toString();
    this.updateView();
    this.timer = setInterval(() => { this.updateView(); }, 1000);
  }
  aboutToDisappear(): void { if (this.timer >= 0) clearInterval(this.timer); }
  private updateView(): void {
    try {
      collectorService.refresh();
      const status: CaptureStatus = collectorService.captureStatus();
      this.pending = collectorService.pending;
      this.sent = collectorService.sent;
      this.blocked = collectorService.blocked;
      this.frames = status.frames;
      this.active = status.active;
      this.captureLabel = status.state === 8 ? '隐私页面暂停' : status.active ? '正在采集' :
        status.state === -2 ? '等待系统授权' : '已停止';
      this.message = status.error || collectorService.message;
    } catch { this.message = '本地存储暂不可用，请保留数据后检查'; }
  }
  private report(error: BusinessError): void {
    collectorService.message = error.message || '操作未完成';
    this.message = collectorService.message;
  }

  build() {
    Scroll() {
      Column({ space: 18 }) {
        Column({ space: 6 }) {
          Text('Jws 采集器').fontSize(29).fontWeight(FontWeight.Bold).fontColor('#17233D')
          Text('手机采集，主动推送到你的电脑').fontSize(15).fontColor('#65718B')
        }.alignItems(HorizontalAlign.Start).width('100%')

        Column({ space: 10 }) {
          Text('电脑连接').fontSize(18).fontWeight(FontWeight.Medium).width('100%')
          TextInput({ placeholder: '接收地址，例如 https://你的花生壳域名', text: this.endpoint })
            .onChange((value: string) => { this.endpoint = value; })
          TextInput({ placeholder: '电脑配置中的接收密钥', text: this.token }).type(InputType.Password)
            .onChange((value: string) => { this.token = value; })
          Row({ space: 10 }) {
            Button('保存设置').onClick(() => {
              try { collectorService.save(this.endpoint, this.token, Number(this.interval)); this.updateView(); }
              catch (error) { this.report(error as BusinessError); }
            })
            Button('测试连接').onClick(async () => {
              try {
                collectorService.save(this.endpoint, this.token, Number(this.interval));
                await collectorService.checkConnection();
                this.updateView();
              } catch (error) { this.report(error as BusinessError); }
            })
          }
        }.padding(18).backgroundColor(Color.White).borderRadius(18).width('100%')

        Column({ space: 12 }) {
          Text('屏幕采集').fontSize(18).fontWeight(FontWeight.Medium).width('100%')
          Text('状态：' + this.captureLabel + '  ·  本次已保存 ' + this.frames.toString() + ' 帧')
            .fontColor(this.active ? '#087F5B' : '#65718B').width('100%')
          TextInput({ placeholder: '采集间隔（秒，至少 5 秒）', text: this.interval }).type(InputType.Number)
            .onChange((value: string) => { this.interval = value; })
          Text('允许系统屏幕采集后，可切换到其他应用。按间隔保存变化的画面；系统停止采集时需重新开始。')
            .fontSize(14).fontColor('#65718B').width('100%')
          Row({ space: 10 }) {
            Button('开始采集').enabled(!this.active).onClick(() => {
              try { collectorService.startCapture(); this.updateView(); }
              catch (error) { this.report(error as BusinessError); }
            })
            Button('停止').onClick(() => { collectorService.stopCapture(); this.updateView(); })
          }
          Text('采集范围是屏幕实际显示的内容。锁屏、受保护页面及未显示的历史消息不保证可采集。')
            .fontSize(13).fontColor('#65718B').width('100%')
        }.padding(18).backgroundColor(Color.White).borderRadius(18).width('100%')

        Column({ space: 10 }) {
          Text('随手记录').fontSize(18).fontWeight(FontWeight.Medium).width('100%')
          TextArea({ placeholder: '输入或粘贴想保存的内容', text: this.content }).height(120)
            .onChange((value: string) => { this.content = value; })
          Button('保存并上报').onClick(() => {
            try { collectorService.addText(this.content); this.content = ''; this.updateView(); }
            catch (error) { this.report(error as BusinessError); }
          })
        }.padding(18).backgroundColor(Color.White).borderRadius(18).width('100%')

        Column({ space: 10 }) {
          Text('待发送 ' + this.pending.toString() + '  ·  本次已送达 ' + this.sent.toString())
            .fontWeight(FontWeight.Medium).width('100%')
          if (this.blocked > 0) {
            Text('有 ' + this.blocked.toString() + ' 条需要检查配置后重试').fontColor('#B45309').width('100%')
          }
          Text(this.message).fontSize(14).fontColor('#526078').width('100%')
          Button('立即补发').onClick(async () => { await collectorService.sync(true); this.updateView(); })
        }.padding(18).backgroundColor('#EAF0FF').borderRadius(18).width('100%')
      }.padding(22).width('100%')
    }.backgroundColor('#F5F7FC').width('100%').height('100%')
  }
}
