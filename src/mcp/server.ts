import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TwitterService } from "../twitter/service.js";
import { registerAccountTools } from "./tools/account.js";
import { registerDiscoveryTools } from "./tools/discovery.js";
import { registerReadPostTools } from "./tools/read-post.js";
import { registerTweetTools } from "./tools/tweets.js";
import { registerUserTools } from "./tools/users.js";

export function createTwitterMcpServer(service: TwitterService): McpServer {
  const server = new McpServer({
    name: "twitter-mcp",
    version: "1.0.0",
  });

  registerReadPostTools(server, service);
  registerTweetTools(server, service);
  registerUserTools(server, service);
  registerDiscoveryTools(server, service);
  registerAccountTools(server, service);

  return server;
}
