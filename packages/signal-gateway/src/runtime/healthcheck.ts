#!/usr/bin/env bun
import { isHealthy } from "../index";
import { loadCellConfig } from "./cellConfig";

/**
 * The health probe of one cell, for `docker HEALTHCHECK` or a supervisor. The gateway has no inbound route; it touches the
 * cell's health file each time the app takes a heartbeat. Exit 0 when the file is fresh, 1 when not. Reads the same env as the cell.
 */
process.exit(isHealthy(loadCellConfig(process.env).healthFile) ? 0 : 1);
