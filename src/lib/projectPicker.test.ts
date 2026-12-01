import { describe, expect, it } from "vitest";
import { matchingProjects, initialProject, projectDestination } from "./projectPicker";
const projects = [{id:"a",name:"Корпус 2",root:"Z:/Объекты/Сёмки",inbox:"Z:/Объекты/Сёмки/_Входящие"},{id:"b",name:"Другой",inbox:"C:/Papka/inbox/b"}];
describe("project picker",()=>{
  it("searches names and paths regardless of case and ё",()=>{expect(matchingProjects(projects,"СЕМКИ")).toEqual([projects[0]]);expect(matchingProjects(projects,"z:/объекты")).toEqual([projects[0]]);});
  it("prefers a valid active project over last used",()=>{expect(initialProject(projects,"a","b")).toBe("b");expect(initialProject(projects,"b","deleted")).toBe("b");expect(initialProject(projects,"b",null)).toBe("b");});
  it("does not reuse a deleted project id",()=>{expect(initialProject(projects,"deleted")).toBe("a");expect(initialProject(projects,"b")).toBe("b");expect(initialProject([], "a")).toBeNull();});
  it("distinguishes local inbox",()=>expect(projectDestination(projects[1])).toContain("локально"));
});
