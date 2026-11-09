# 大模型默认接入地址

全局设置与监听对象的独立 AI 配置共用默认地址。首次打开未填写地址的品牌配置时自动填充；切换服务商时立即替换为新品牌的默认地址，切至自定义／本地部署时清空地址供手动输入。打开已保存的配置时保留原地址，品牌默认地址也允许修改。修改后仍需点击保存才会生效。

地址使用 OpenAI Chat Completions 兼容接口的 Base URL，请求时服务端追加 `/chat/completions`。同品牌下修改模型名称不改变地址，以支持代理、自定义网关和不同地域。

下表按 2026-10-16 官方文档核对：

| 服务商 | 默认 Base URL | 官方来源 |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | [API Overview](https://developers.openai.com/api/reference/overview) |
| DeepSeek | `https://api.deepseek.com` | [首次调用 API](https://api-docs.deepseek.com/zh-cn/) |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | [获取与配置 API Key](https://help.aliyun.com/zh/model-studio/get-api-key) |
| 智谱 AI | `https://open.bigmodel.cn/api/paas/v4` | [官方调用示例](https://docs.bigmodel.cn/cn/best-practice/case/ai-search-engine) |
| Moonshot | `https://api.moonshot.cn/v1` | [API 概述](https://platform.kimi.com/docs/api/overview) |
| OpenRouter | `https://openrouter.ai/api/v1` | [Quickstart](https://openrouter.ai/docs/quickstart) |

通义千问默认使用华北 2（北京）地址。其他地域、业务空间或套餐请按对应文档手动修改地址，搭配该地址对应的密钥。

Cloudflare Workers AI 沿用现有专用接口，由服务端使用 Account ID 和模型名称生成 URL，界面无需填写 Base URL。自定义／本地部署没有预填地址，输入框提供本机地址示例。
