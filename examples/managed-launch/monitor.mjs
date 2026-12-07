#!/usr/bin/env node
import { checkDemoHealth } from './health.mjs';

await checkDemoHealth();
