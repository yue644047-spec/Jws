import { http } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { QueueRecord, PushResult, PushTransport } from '../core/Outbox';
import { FileQueue } from './FileQueue';

export class CollectorSettings {
  endpoint: string = '';
  token: string = '';
  device: string = '';
  intervalSeconds: number = 15;
}
class Submission {
  clientId: string = '';
  device: string = '';
  kind: string = '';
  source: string = '';
  app: string = '';
  title: string = '';
  text: string = '';
  url: string = '';
  image: string = '';
  createdAt: number = 0;
}
class DeliveryAck {
  accepted: boolean = false;
  id: string = '';
  clientId: string = '';
  device: string = '';
}
export function validEndpoint(value: string): boolean {
  return /^https?:\/\/[^\/\s?#@]+(?:\/[^?#\s]*)?$/.test(value);
}

export class HubTransport implements PushTransport {
  private settings: CollectorSettings;
  private files: FileQueue;
  constructor(settings: CollectorSettings, files: FileQueue) {
    this.settings = settings;
    this.files = files;
  }
  async send(row: QueueRecord): Promise<PushResult> {
    const result = new PushResult();
    if (!validEndpoint(this.settings.endpoint) || this.settings.token.length < 16) {
      result.retryable = false;
      result.error = '请先填写接收地址和密钥';
      return result;
    }
    const request = http.createHttp();
    try {
      const data = new Submission();
      data.clientId = row.clientId; data.device = row.device; data.kind = row.kind;
      data.source = row.source; data.app = row.app; data.title = row.title;
      data.text = row.text; data.url = row.url; data.createdAt = row.createdAt;
      if (row.imageFile) {
        data.image = new util.Base64Helper().encodeToStringSync(new Uint8Array(this.files.readImage(row.imageFile)));
      }
      const response = await request.request(this.settings.endpoint.replace(/\/+$/, '') + '/api/items', {
        method: http.RequestMethod.POST,
        header: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + this.settings.token },
        extraData: JSON.stringify(data), expectDataType: http.HttpDataType.STRING,
        connectTimeout: 5000, readTimeout: 15000
      });
      if (response.responseCode === 200 || response.responseCode === 201) {
        const ack = JSON.parse(response.result as string) as DeliveryAck;
        result.accepted = ack.accepted === true;
        result.id = typeof ack.id === 'string' ? ack.id : '';
        result.clientId = ack.clientId; result.device = ack.device;
        if (!result.accepted) result.error = '电脑没有返回有效的接收确认';
      } else {
        result.retryable = response.responseCode >= 500 || response.responseCode === 408 || response.responseCode === 429;
        result.error = response.responseCode === 401 ? '接收密钥不正确，请修改后重试' :
          response.responseCode === 409 ? '提交标识冲突，记录已保留' :
            '电脑返回错误：' + response.responseCode.toString();
      }
    } catch { result.error = '电脑暂不可达或接收未完成，稍后补发'; }
    finally { request.destroy(); }
    return result;
  }
  async check(): Promise<string> {
    if (!validEndpoint(this.settings.endpoint) || this.settings.token.length < 16) return '请先填写接收地址和密钥';
    const request = http.createHttp();
    try {
      const response = await request.request(this.settings.endpoint.replace(/\/+$/, '') + '/api/stats', {
        method: http.RequestMethod.GET, header: { 'Authorization': 'Bearer ' + this.settings.token },
        expectDataType: http.HttpDataType.STRING, connectTimeout: 5000, readTimeout: 5000
      });
      return response.responseCode === 200 ? '电脑连接正常，密钥验证通过' :
        response.responseCode === 401 ? '接收密钥不正确' : '电脑返回错误：' + response.responseCode.toString();
    } catch { return '暂时无法连接电脑，已采集数据保留在手机'; }
    finally { request.destroy(); }
  }
}
