cmake_minimum_required(VERSION 3.24)
project(hybrid3dgs LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

option(H3D_BUILD_VIEWER "Build the CUDA viewer (requires CUDA toolkit + OpenGL)" ON)
set(H3D_CUDA_ARCHS "70;75;86;89" CACHE STRING "CUDA architectures")

# ---------------- CPU core (loaders + shared math) ----------------
add_library(h3d_core STATIC src/scene_io.cpp)
target_include_directories(h3d_core PUBLIC src)

# ---------------- CPU-only tests ----------------
enable_testing()
foreach(t IN ITEMS test_scene_io test_physics_golden test_mlp_golden)
    add_executable(${t} tests/${t}.cpp)
    target_link_libraries(${t} PRIVATE h3d_core)
endforeach()
add_test(NAME scene_io COMMAND test_scene_io)
add_test(NAME physics_golden
         COMMAND test_physics_golden ${CMAKE_CURRENT_SOURCE_DIR}/tests/goldens/physics_golden.bin)
add_test(NAME mlp_golden
         COMMAND test_mlp_golden ${CMAKE_CURRENT_SOURCE_DIR}/tests/goldens/mlp_golden.bin)
set_tests_properties(physics_golden mlp_golden PROPERTIES SKIP_RETURN_CODE 77)

# ---------------- CUDA viewer ----------------
if(H3D_BUILD_VIEWER)
    enable_language(CUDA)
    find_package(CUDAToolkit REQUIRED)
    find_package(OpenGL REQUIRED)

    include(FetchContent)

    set(GLFW_BUILD_DOCS OFF CACHE BOOL "" FORCE)
    set(GLFW_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    set(GLFW_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
    FetchContent_Declare(glfw
        GIT_REPOSITORY https://github.com/glfw/glfw
        GIT_TAG 3.4
        GIT_SHALLOW ON)

    FetchContent_Declare(imgui
        GIT_REPOSITORY https://github.com/ocornut/imgui
        GIT_TAG v1.91.8
        GIT_SHALLOW ON)

    # Torch-free CUDA rasterizer core of INRIA 3DGS (research/non-commercial
    # license — see docs/design.md#licensing). Pinned commit; needs its glm
    # submodule, which FetchContent clones by default.
    FetchContent_Declare(dgr
        GIT_REPOSITORY https://github.com/graphdeco-inria/diff-gaussian-rasterization
        GIT_TAG 59f5f77e3ddbac3ed9db93ec2cfe99ed6c5d121d)

    FetchContent_MakeAvailable(glfw imgui dgr)

    # imgui ships no CMakeLists; build the pieces we use.
    add_library(imgui_glfw_gl3 STATIC
        ${imgui_SOURCE_DIR}/imgui.cpp
        ${imgui_SOURCE_DIR}/imgui_draw.cpp
        ${imgui_SOURCE_DIR}/imgui_tables.cpp
        ${imgui_SOURCE_DIR}/imgui_widgets.cpp
        ${imgui_SOURCE_DIR}/backends/imgui_impl_glfw.cpp
        ${imgui_SOURCE_DIR}/backends/imgui_impl_opengl3.cpp)
    target_include_directories(imgui_glfw_gl3 PUBLIC
        ${imgui_SOURCE_DIR} ${imgui_SOURCE_DIR}/backends)
    target_link_libraries(imgui_glfw_gl3 PUBLIC glfw)

    set_target_properties(CudaRasterizer PROPERTIES CUDA_ARCHITECTURES "${H3D_CUDA_ARCHS}")

    add_executable(hybrid3dgs_viewer
        src/main.cpp
        src/gl_present.cpp
        cuda/kernels.cu
        cuda/rasterizer_bridge.cu)
    set_target_properties(hybrid3dgs_viewer PROPERTIES
        CUDA_ARCHITECTURES "${H3D_CUDA_ARCHS}"
        CUDA_STANDARD 17)
    target_link_libraries(hybrid3dgs_viewer PRIVATE
        h3d_core imgui_glfw_gl3 glfw OpenGL::GL CudaRasterizer CUDA::cudart)
    target_include_directories(hybrid3dgs_viewer PRIVATE ${CUDAToolkit_INCLUDE_DIRS})
endif()
