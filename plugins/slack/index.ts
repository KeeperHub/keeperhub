import type { IntegrationPlugin } from "../registry";
import { registerIntegration } from "../registry-core";
import { SlackIcon } from "./icon";
import { REPLY_BROADCAST_DEFAULT } from "./thread-fields";

const slackPlugin: IntegrationPlugin = {
  type: "slack",
  egress: "fixed-host",
  label: "Slack",
  description: "Send messages to Slack channels",

  icon: SlackIcon,

  formFields: [
    {
      id: "apiKey",
      label: "Bot Token",
      type: "password",
      placeholder: "xoxb-...",
      configKey: "apiKey",
      envVar: "SLACK_API_KEY",
      helpText: "Create a Slack app and get your Bot Token from ",
      helpLink: {
        text: "api.slack.com/apps",
        url: "https://api.slack.com/apps",
      },
    },
  ],

  testConfig: {
    getTestFunction: async () => {
      const { testSlack } = await import("./test");
      return testSlack;
    },
  },

  actions: [
    {
      slug: "send-message",
      label: "Send Slack Message",
      description: "Send a message to a Slack channel",
      category: "Slack",
      stepFunction: "sendSlackMessageStep",
      stepImportPath: "send-slack-message",
      outputFields: [
        { field: "ts", description: "Message timestamp" },
        { field: "channel", description: "Channel ID" },
      ],
      configFields: [
        {
          key: "slackChannel",
          label: "Channel",
          type: "template-input",
          placeholder: "#general or {{NodeName.channel}}",
          example: "#general",
          required: true,
        },
        {
          key: "slackMessage",
          label: "Message",
          type: "template-textarea",
          placeholder:
            "Your message. Use {{NodeName.field}} to insert data from previous nodes.",
          rows: 4,
          example: "Hello from my workflow!",
          required: true,
        },
        {
          key: "slackThreadTs",
          label: "Thread TS",
          type: "template-input",
          placeholder: "Leave empty to post to the channel",
          example: "",
          helpText:
            "Reply in the thread of this message. Use the ts output of the Send Slack Message step that started the thread.",
        },
        {
          key: "slackReplyBroadcast",
          label: "Also send to channel",
          type: "switch",
          defaultValue: REPLY_BROADCAST_DEFAULT,
          helpText:
            "Show the thread reply in the channel as well. Only applies when Thread TS is set.",
        },
      ],
    },
  ],
};

// Auto-register on import
registerIntegration(slackPlugin);

export default slackPlugin;
